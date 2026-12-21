import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { DatabaseService } from '../../../database/database.service.js';
import { AiClient } from './ai-client.js';
import { FIELD_BY_KEY, IMPORT_FIELDS, type ImportFieldKey } from './import-fields.js';
import { MIN_AI_CONFIDENCE, type ColumnMatch } from './column-matcher.js';
import type { TranslatableField } from './import-normalise.js';

/** Strings per translation call, and calls in flight at once. */
const BATCH_SIZE = 50;
const CONCURRENCY = 4;
const MAX_TRANSLATION = 1000;

export interface TranslationRequest {
  readonly field: TranslatableField;
  readonly text: string;
}

export const translationKey = (field: string, text: string) => `${field}\u0000${text}`;

const TRANSLATE_SYSTEM = [
  'You translate cells of a Japanese used-car list into English for a New Zealand dealer portal.',
  'Keep numbers, codes and Latin text as written. Never add information.',
  'model: the official English Nissan model name (ノート → Note, セレナ → Serena, NV100クリッパー → NV100 Clipper, デイズ → Dayz).',
  'grade: the trim in English letters (ハイウェイスターX → Highway Star X).',
  'color: a plain English colour name (パールホワイト → Pearl White).',
  'remarks and memo: short, plain English.',
  'When the field lists allowed values, answer with exactly one of them.',
  'Reply with JSON only: {"items":[{"i":<number>,"en":"<English>"}]}, one item for every input item.',
].join(' ');

const translationAnswer = z.object({
  items: z.array(z.object({ i: z.number().int(), en: z.string() })),
});

const MATCH_SYSTEM = [
  'You match the columns of a Japanese used-car spreadsheet to vehicle database fields.',
  'Use the sample values to confirm a match, not only the header: K13-099647-style values are a chassis number;',
  '3–4 digit numbers under a 千円 header are a price in thousands of yen.',
  'Never give a field listed as taken, and give each field to at most one column.',
  'For every column also give headerEn, the header in English.',
  'Reply with JSON only: {"columns":[{"index":<number>,"field":"<field key>"|null,"confidence":<0 to 1>,"headerEn":"<English>"}]}.',
].join(' ');

const matchAnswer = z.object({
  columns: z.array(
    z.object({
      index: z.number().int(),
      field: z.string().nullable(),
      confidence: z.number().min(0).max(1),
      headerEn: z.string().nullable().optional(),
    }),
  ),
});

/** Allowed values the translator must pick from, per field. */
const ALLOWED: Partial<Record<TranslatableField, readonly string[]>> = {
  fuelType: ['Gasoline', 'Diesel', 'Hybrid', 'Electric'],
  vehicleHistory: ['General', 'Rental', 'Lease (business use)'],
  welfareVehicle: ['Taxable', 'Non-taxable', 'None'],
};

/**
 * The AI half of the vehicle list import: column matching for headers the rules do not know, and
 * translation of the Japanese cells the dictionaries do not cover, cached by (field, source text)
 * across files and admins. A failure never fails the import: it just leaves cells untranslated.
 */
@Injectable()
export class ImportTranslationService {
  private readonly logger = new Logger(ImportTranslationService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ai: AiClient,
  ) {}

  get enabled(): boolean {
    return this.ai.enabled;
  }

  /**
   * One call per file for the columns the names did not match. Returns the AI's matches for those
   * columns; unknown and already-taken fields, and confidence under 0.6, become no match.
   */
  async matchColumns(
    unmatched: readonly { readonly index: number; readonly header: string; readonly samples: readonly string[] }[],
    taken: ReadonlySet<ImportFieldKey>,
  ): Promise<ColumnMatch[]> {
    if (!this.ai.enabled || unmatched.length === 0) return [];
    const fields = IMPORT_FIELDS.map((f) => ({ key: f.key, header: f.header, format: f.format }));
    try {
      const answer = await this.ai.json('column-match', MATCH_SYSTEM, { fields, taken: [...taken], columns: unmatched }, matchAnswer);
      const byIndex = new Map(answer.columns.map((c) => [c.index, c]));
      return unmatched.map(({ index, header }) => {
        const found = byIndex.get(index);
        const field = found?.field && FIELD_BY_KEY.has(found.field as ImportFieldKey) ? (found.field as ImportFieldKey) : null;
        const usable = field && !taken.has(field) && (found?.confidence ?? 0) >= MIN_AI_CONFIDENCE;
        return {
          index,
          header,
          field: usable ? field : null,
          confidence: usable ? found!.confidence : 0,
          headerEn: found?.headerEn ?? null,
        };
      });
    } catch {
      // Logged by the client; the columns stay unmatched.
      return [];
    }
  }

  /**
   * English for each distinct (field, text): from the cache first, then the AI in parallel batches.
   * Texts that could not be translated are absent from the result.
   */
  async translate(requests: readonly TranslationRequest[]): Promise<Map<string, string>> {
    const distinct = new Map<string, TranslationRequest>();
    for (const r of requests) distinct.set(translationKey(r.field, r.text), r);
    const result = new Map<string, string>();
    if (distinct.size === 0) return result;

    const cached = await this.db.asCurrentUser((tx) =>
      tx.vehicleImportTranslation.findMany({
        where: { OR: groupByField([...distinct.values()]).map(([field, texts]) => ({ field, sourceText: { in: texts } })) },
        select: { field: true, sourceText: true, translatedText: true },
      }),
    );
    for (const row of cached) result.set(translationKey(row.field, row.sourceText), row.translatedText);

    const missing = [...distinct.values()].filter((r) => !result.has(translationKey(r.field, r.text)));
    if (missing.length === 0 || !this.ai.enabled) return result;

    const batches = groupByField(missing).flatMap(([field, texts]) => chunk(texts, BATCH_SIZE).map((batch) => ({ field, batch })));
    const fresh: { field: TranslatableField; sourceText: string; translatedText: string }[] = [];
    await runLimited(batches, CONCURRENCY, async ({ field, batch }) => {
      const translated = await this.translateBatch(field, batch);
      for (const [text, english] of translated) {
        result.set(translationKey(field, text), english);
        fresh.push({ field, sourceText: text, translatedText: english });
      }
    });

    if (fresh.length > 0) {
      await this.db.asCurrentUser((tx) => tx.vehicleImportTranslation.createMany({ data: fresh, skipDuplicates: true }));
    }
    this.logger.log({ message: 'Import translation', cached: cached.length, translated: fresh.length, failed: missing.length - fresh.length });
    return result;
  }

  private async translateBatch(field: TranslatableField, texts: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const meta = FIELD_BY_KEY.get(field)!;
    const user = {
      field,
      format: meta.format,
      ...(ALLOWED[field] ? { allowedValues: ALLOWED[field] } : {}),
      items: texts.map((ja, i) => ({ i, ja })),
    };
    try {
      const answer = await this.ai.json(`translate:${field}`, TRANSLATE_SYSTEM, user, translationAnswer);
      for (const item of answer.items) {
        const text = texts[item.i];
        const english = item.en.trim();
        if (text !== undefined && english && english.length <= MAX_TRANSLATION) out.set(text, english);
      }
    } catch {
      // Logged by the client; these cells keep their text and get a warning.
    }
    return out;
  }
}

function groupByField(requests: readonly TranslationRequest[]): [TranslatableField, string[]][] {
  const groups = new Map<TranslatableField, string[]>();
  for (const r of requests) groups.set(r.field, [...(groups.get(r.field) ?? []), r.text]);
  return [...groups];
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function runLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
