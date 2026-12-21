import { Injectable, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { RequestContext } from '../../../common/context/request-context.js';
import { RowErrorsException, type RowErrors } from '../../../common/http/all-exceptions.filter.js';
import { DatabaseService, type Tx } from '../../../database/database.service.js';
import { AuditAction } from '../../audit/audit-actions.js';
import { AuditService } from '../../audit/audit.service.js';
import { SettingsService } from '../../settings/settings.service.js';
import { compactChassisKey } from '../../vehicles/chassis-key.js';
import { batchVehicleItemSchema, type BatchVehicleItemInput } from '../../vehicles/vehicles.schemas.js';
import { VehiclesService, type SavedBatchRow } from '../../vehicles/vehicles.service.js';
import { englishHeader, matchByName, resolveClaims, type ColumnMatch } from './column-matcher.js';
import type { CommitRequest, ExtractRequest } from './csv-import.schemas.js';
import { CSV_IMPORT_LIMITS } from './csv-import.schemas.js';
import { CsvImportRepository, type ChassisMatch } from './csv-import.repository.js';
import type { CommitResponse, ExtractResponse, ExtractRowResponse } from './csv-import.response.js';
import {
  FIELD_BY_KEY,
  IMPORT_FIELDS,
  IMPORT_FIELD_KEYS,
  checkValues,
  duplicateChassisProblems,
  emptyValues,
  type FieldProblem,
  type ImportFieldKey,
  type ImportValues,
} from './import-fields.js';
import {
  fromEnglish,
  headerMultiplier,
  nfkc,
  normaliseCell,
  type CellContext,
  type CellResult,
  type TranslatableField,
} from './import-normalise.js';
import { ImportTranslationService, translationKey } from './translation.service.js';

const SAMPLES_PER_COLUMN = 5;
const NOT_TRANSLATED = "Couldn't translate automatically. Check this value.";
const NO_PHOTOS = 'No photos yet. Use Bulk upload images.';
const SOLD = 'This chassis is already sold.';
/** A 2,000-row commit writes several rows per vehicle in one transaction. */
const COMMIT_TIMEOUT_MS = 240_000;
const AUDIT_LIST_LIMIT = 50;

/** Required fields an admin cannot be expected to type for every row: at least one must match a column. */
const KEY_FIELDS = IMPORT_FIELDS.filter((f) => f.required);

/** What the chassis lookup says about one row. */
interface Lookup {
  readonly mode: 'CREATE' | 'UPDATE';
  readonly existingVehicleId: string | null;
  readonly sold: boolean;
  readonly hasPhotos: boolean;
}

/**
 * The vehicle list import on /admin/upload. `extract` matches the columns to vehicle fields,
 * translates and normalises the cells, and checks every row, writing nothing but the translation
 * cache and the audit entry. `commit` checks the admin's verified rows again and saves them all in
 * one transaction through the batch upsert (POST /vehicles/batch), or nothing.
 */
@Injectable()
export class CsvImportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: CsvImportRepository,
    private readonly settings: SettingsService,
    private readonly translation: ImportTranslationService,
    private readonly vehicles: VehiclesService,
    private readonly audit: AuditService,
  ) {}

  async extract(input: ExtractRequest): Promise<ExtractResponse> {
    checkFileLimits(input);
    const { locations, extra } = await this.db.asCurrentUser(async (tx) => ({
      locations: await this.locations(tx),
      extra: await this.repo.extraSynonyms(tx),
    }));

    // 1. Columns: names first, then the AI for what is left (one call per file).
    const rows = input.rows.filter((row) => row.cells.some((cell) => cell.trim() !== ''));
    let matches = resolveClaims(matchByName(input.headers, extra));
    const taken = new Set(matches.flatMap((m) => (m.field ? [m.field] : [])));
    const unmatched = matches
      .filter((m) => !m.field)
      .map((m) => ({ index: m.index, header: m.header, samples: samplesOf(rows, m.index) }));
    const aiMatches = new Map((await this.translation.matchColumns(unmatched, taken)).map((m) => [m.index, m]));
    matches = resolveClaims(matches.map((m) => aiMatches.get(m.index) ?? m));
    if (!KEY_FIELDS.some((f) => matches.some((m) => m.field === f.key))) {
      throw new UnprocessableEntityException(
        `None of the columns could be matched to ${KEY_FIELDS.map((f) => f.header).join(', ')}. Check that the first row holds the column headers.`,
      );
    }
    const columnOf = new Map(matches.flatMap((m) => (m.field ? [[m.field, m] as const] : [])));

    // 2. Cells: rules and dictionaries, then translation for what is left.
    const cells = rows.map((row) => this.readRow(row.cells, columnOf, locations));
    const pending = cells.flatMap((row) =>
      [...row.results].flatMap(([field, r]) => {
        const text = row.raw.get(field)!;
        // The cache holds up to 500 characters; a longer text keeps its warning.
        return r.needsAi && text.length <= CSV_IMPORT_LIMITS.maxCellChars ? [{ field: field as TranslatableField, text }] : [];
      }),
    );
    const english = pending.length > 0 ? await this.translation.translate(pending) : new Map<string, string>();

    // 3. Checks, and what the portal already holds for each chassis.
    const built = cells.map((row, i) => ({ line: rows[i]!.line, ...finishRow(row, english, { locations }) }));
    const { lookups, problems, duplicates } = await this.db.asCurrentUser(async (tx) => {
      const found = await this.lookupChassis(tx, built.map((r) => r.values.vinChassis));
      const dupes = duplicateChassisProblems(built.map((r) => ({ line: r.line, vinChassis: r.values.vinChassis })));
      return { lookups: found, problems: dupes.problems, duplicates: dupes.duplicates };
    });

    const out: ExtractRowResponse[] = built.map((row) => {
      const lookup = row.values.vinChassis ? lookups.get(row.values.vinChassis.toUpperCase()) : undefined;
      const errors: FieldProblem[] = [...checkValues(row.values, locations), ...(problems.get(row.line) ?? [])];
      if (lookup?.sold) errors.push({ field: null, message: SOLD });
      const warnings = [...row.warnings];
      if (row.values.vinChassis && lookup && !lookup.sold && !lookup.hasPhotos) warnings.push({ field: null, message: NO_PHOTOS });
      return {
        line: row.line,
        mode: lookup?.mode ?? 'CREATE',
        existingVehicleId: lookup?.existingVehicleId ?? null,
        values: row.values,
        original: row.original,
        translated: row.translated,
        errors,
        warnings,
      };
    });

    const columns = matches.map((m) => ({
      index: m.index,
      header: m.header,
      headerEn: englishHeader(m),
      field: m.field,
      confidence: m.field ? m.confidence : 0,
    }));
    const validCount = out.filter((r) => r.errors.length === 0).length;
    const translatedCells = out.reduce((sum, r) => sum + r.translated.length, 0);
    const unmatchedColumns = matches.filter((m) => !m.field).map((m) => m.header);
    const stats = {
      rowCount: out.length,
      validCount,
      issueCount: out.length - validCount,
      newCount: out.filter((r) => r.mode === 'CREATE').length,
      updateCount: out.filter((r) => r.mode === 'UPDATE').length,
      translatedCells,
      missing: IMPORT_FIELD_KEYS.map((field) => ({ field, count: out.filter((r) => r.values[field] === null).length })).filter(
        (m) => m.count > 0,
      ),
      unmatchedColumns,
      duplicateChassis: duplicates,
    };

    await this.db.asCurrentUser((tx) =>
      this.audit.record(tx, {
        action: AuditAction.VehicleListExtracted,
        outcome: 'SUCCESS',
        target: { type: 'vehicle_list', id: input.fileName.slice(0, 64) },
        metadata: { fileName: input.fileName, rowCount: out.length, translatedCells, unmatchedColumns: unmatchedColumns.slice(0, 60) },
      }),
    );
    return { columns, rows: out, stats };
  }

  async commit(input: CommitRequest): Promise<CommitResponse> {
    if (input.rows.length > CSV_IMPORT_LIMITS.maxRows) {
      throw new PayloadTooLargeException(`At most ${CSV_IMPORT_LIMITS.maxRows.toLocaleString('en-NZ')} rows can be uploaded at once.`);
    }
    const userId = this.requirePrincipal().userId;
    const startedAt = new Date();
    const rows = input.rows.map((row) => ({ line: row.line, values: toValues(row.values) }));

    // 1. The same checks as the browser and extract, then the chassis lookup.
    const { locations, lookups } = await this.db.asCurrentUser(async (tx) => ({
      locations: await this.locations(tx),
      lookups: await this.lookupChassis(tx, rows.map((r) => r.values.vinChassis)),
    }));
    const { problems: duplicates } = duplicateChassisProblems(rows.map((r) => ({ line: r.line, vinChassis: r.values.vinChassis })));
    const failed: RowErrors[] = [];
    const items: BatchVehicleItemInput[] = [];
    for (const row of rows) {
      const errors: FieldProblem[] = [...checkValues(row.values, locations), ...(duplicates.get(row.line) ?? [])];
      const lookup = row.values.vinChassis ? lookups.get(row.values.vinChassis.toUpperCase()) : undefined;
      if (lookup?.sold) errors.push({ field: 'vinChassis', message: SOLD });
      if (errors.length === 0) {
        const parsed = batchVehicleItemSchema.safeParse(toBatchItem(row.values));
        if (parsed.success) items.push(parsed.data);
        // The §3 checks should cover the batch rules; anything left is reported on its field.
        else for (const issue of parsed.error.issues) errors.push({ field: issueField(issue.path), message: issue.message });
      }
      if (errors.length > 0) failed.push({ line: row.line, errors });
    }
    if (failed.length > 0) {
      throw new RowErrorsException(`${failed.length} ${failed.length === 1 ? "row didn't" : "rows didn't"} pass the check.`, failed);
    }

    // 2. One transaction: the batch upsert, then the import batch record and the audit entry.
    let importBatchId = '';
    let saved: readonly SavedBatchRow[] = [];
    const result = await this.vehicles.batchCreate(
      { publish: input.publish, upsert: true, vehicles: items },
      {
        timeoutMs: COMMIT_TIMEOUT_MS,
        afterSave: async (tx, rowsSaved) => {
          saved = rowsSaved;
          const created = rowsSaved.filter((r) => r.action === 'CREATED').length;
          importBatchId = await this.repo.recordBatch(tx, {
            fileName: input.fileName,
            userId,
            startedAt,
            created,
            updated: rowsSaved.length - created,
            vehicleIds: rowsSaved.map((r) => r.id),
          });
          await this.audit.record(tx, {
            action: AuditAction.VehicleListCommitted,
            outcome: 'SUCCESS',
            target: { type: 'vehicle_import_batch', id: importBatchId },
            metadata: {
              fileName: input.fileName,
              publish: input.publish,
              createdCount: created,
              updatedCount: rowsSaved.length - created,
              importBatchId,
              vehicleIds: rowsSaved.map((r) => r.id).slice(0, AUDIT_LIST_LIMIT),
            },
          });
        },
      },
    );

    const vehicles = result.items.map((vehicle, i) => ({
      line: rows[i]!.line,
      vehicleId: vehicle.id,
      stockId: vehicle.stockId,
      action: saved[i]!.action,
      title: `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
      totalBuyPriceNZD: vehicle.totalBuyPriceNZD,
    }));
    const createdCount = vehicles.filter((v) => v.action === 'CREATED').length;
    return {
      importBatchId,
      publish: input.publish,
      createdCount,
      updatedCount: vehicles.length - createdCount,
      totalNZD: Math.round(vehicles.reduce((sum, v) => sum + v.totalBuyPriceNZD, 0) * 100) / 100,
      vehicles,
    };
  }

  /** One row's cells through the rules: results per matched field, and the raw text of each. */
  private readRow(cells: readonly string[], columnOf: ReadonlyMap<ImportFieldKey, ColumnMatch>, locations: readonly string[]): RawRow {
    const results = new Map<ImportFieldKey, CellResult>();
    const raw = new Map<ImportFieldKey, string>();
    for (const [field, column] of columnOf) {
      const cell = nfkc(cells[column.index] ?? '');
      if (!cell) continue;
      raw.set(field, cell);
      results.set(field, normaliseCell(field, cell, { multiplier: headerMultiplier(field, column.header), locations }));
    }
    return { results, raw };
  }

  /** Map of upper-case chassis → what the batch upsert would do with it. */
  private async lookupChassis(tx: Tx, chassis: readonly (string | null)[]): Promise<Map<string, Lookup>> {
    const wanted = [...new Set(chassis.flatMap((c) => (c ? [c.toUpperCase()] : [])))];
    const found = await this.repo.findByChassis(tx, wanted);
    const queued = await this.repo.queuedPhotoKeys(tx, wanted.map(compactChassisKey));
    const out = new Map<string, Lookup>();
    for (const vin of wanted) {
      const same = found.filter((v) => v.vinChassis.trim().toUpperCase() === vin);
      const match: ChassisMatch | undefined = same.find((v) => v.status !== 'WITHDRAWN') ?? same.find((v) => v.status === 'WITHDRAWN');
      const waiting = queued.has(compactChassisKey(vin));
      if (!match) {
        out.set(vin, { mode: 'CREATE', existingVehicleId: null, sold: false, hasPhotos: waiting });
      } else if (match.status === 'SOLD') {
        out.set(vin, { mode: 'CREATE', existingVehicleId: null, sold: true, hasPhotos: true });
      } else {
        out.set(vin, { mode: 'UPDATE', existingVehicleId: match.id, sold: false, hasPhotos: match.imageCount > 0 || waiting });
      }
    }
    return out;
  }

  private async locations(tx: Tx): Promise<string[]> {
    return (await this.settings.getSnapshot(tx)).pricing.locationCharges.map((l) => l.location);
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('CsvImportService requires an authenticated principal');
    return principal;
  }
}

interface RawRow {
  readonly results: Map<ImportFieldKey, CellResult>;
  readonly raw: Map<ImportFieldKey, string>;
}

/** Applies the translations and builds the row's values, originals and warnings. */
function finishRow(
  row: RawRow,
  english: ReadonlyMap<string, string>,
  ctx: Pick<CellContext, 'locations'>,
): { values: ImportValues; original: Partial<Record<ImportFieldKey, string>>; translated: ImportFieldKey[]; warnings: FieldProblem[] } {
  const values = emptyValues();
  const original: Partial<Record<ImportFieldKey, string>> = {};
  const translated: ImportFieldKey[] = [];
  const warnings: FieldProblem[] = [];
  for (const field of IMPORT_FIELD_KEYS) {
    const raw = row.raw.get(field);
    let result = row.results.get(field);
    if (raw === undefined || !result) continue;
    if (result.needsAi) {
      const en = english.get(translationKey(field, raw));
      result = en !== undefined ? fromEnglish(field, en, raw, { multiplier: 1, locations: ctx.locations }) : { value: raw, translated: false, warning: NOT_TRANSLATED };
    }
    values[field] = result.value;
    if (result.value !== raw) original[field] = raw;
    if (result.translated) translated.push(field);
    if (result.warning) warnings.push({ field, message: result.warning });
  }
  return { values, original, translated, warnings };
}

function checkFileLimits(input: ExtractRequest): void {
  const { maxHeaders, maxRows, maxCellChars } = CSV_IMPORT_LIMITS;
  if (input.headers.length === 0) throw new UnprocessableEntityException('The file has no header row.');
  if (input.rows.length === 0) throw new UnprocessableEntityException('The file has no vehicle rows.');
  if (input.headers.length > maxHeaders) {
    throw new PayloadTooLargeException(`The file has ${input.headers.length} columns; the most is ${maxHeaders}.`);
  }
  if (input.rows.length > maxRows) {
    throw new PayloadTooLargeException(`The file has ${input.rows.length.toLocaleString('en-NZ')} rows; the most is ${maxRows.toLocaleString('en-NZ')}.`);
  }
  const lines = new Set<number>();
  for (const row of input.rows) {
    if (lines.has(row.line)) throw new UnprocessableEntityException(`Line ${row.line} appears twice.`);
    lines.add(row.line);
    if (row.cells.length > maxHeaders) throw new PayloadTooLargeException(`Line ${row.line} has more than ${maxHeaders} cells.`);
    if (row.cells.some((cell) => cell.length > maxCellChars)) {
      throw new UnprocessableEntityException(`Line ${row.line} has a cell longer than ${maxCellChars} characters.`);
    }
  }
  if (input.headers.some((h) => h.length > maxCellChars)) {
    throw new UnprocessableEntityException(`A column header is longer than ${maxCellChars} characters.`);
  }
}

function samplesOf(rows: readonly { readonly cells: readonly string[] }[], index: number): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const cell = nfkc(row.cells[index] ?? '');
    if (cell && !out.includes(cell)) out.push(cell.slice(0, 100));
    if (out.length === SAMPLES_PER_COLUMN) break;
  }
  return out;
}

/** The commit's values: every field, trimmed, empty as null. */
function toValues(values: Partial<Record<ImportFieldKey, string>>): ImportValues {
  const out = emptyValues();
  for (const key of IMPORT_FIELD_KEYS) {
    const v = values[key]?.trim();
    out[key] = v ? v : null;
  }
  return out;
}

/** A checked row as a POST /vehicles/batch row: numbers as integers, make Nissan, empty left out. */
function toBatchItem(values: ImportValues): Record<string, unknown> {
  const item: Record<string, unknown> = { make: 'Nissan' };
  for (const key of IMPORT_FIELD_KEYS) {
    const v = values[key];
    if (v === null) continue;
    item[key] = key === 'odometerKm' || key === 'carCostJPY' || key === 'doors' ? Number(v) : v;
  }
  return item;
}

function issueField(path: readonly PropertyKey[]): ImportFieldKey | null {
  const key = path[0];
  return typeof key === 'string' && FIELD_BY_KEY.has(key as ImportFieldKey) ? (key as ImportFieldKey) : null;
}
