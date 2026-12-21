import { z } from 'zod';
import { IMPORT_FIELD_KEYS } from './import-fields.js';

/** Limits the browser enforces; the server checks them again (413 / 422 with a message). */
export const CSV_IMPORT_LIMITS = { maxHeaders: 60, maxRows: 2_000, maxCellChars: 500 } as const;

const fileName = z.string().trim().min(1).max(255);
/** Record number in the file; the header is line 1. */
const line = z.number().int().min(2).max(10_000_000);

/** POST /vehicle-imports/extract: the file as the browser read it. */
export const extractRequestSchema = z.strictObject({
  fileName,
  /** Information only: the text is already decoded. */
  encoding: z.enum(['UTF-8', 'Shift_JIS']),
  delimiter: z.enum(['comma', 'tab']),
  headers: z.array(z.string()),
  rows: z.array(z.strictObject({ line, cells: z.array(z.string()) })),
});
export type ExtractRequest = z.infer<typeof extractRequestSchema>;

/** POST /vehicle-imports/commit: the rows the admin kept, as the table's text values. */
export const commitRequestSchema = z
  .strictObject({
    fileName,
    publish: z.boolean(),
    rows: z
      .array(
        z.strictObject({
          line,
          values: z.partialRecord(z.enum(IMPORT_FIELD_KEYS), z.string().max(CSV_IMPORT_LIMITS.maxCellChars)),
        }),
      )
      .min(1),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<number>();
    for (const [i, row] of body.rows.entries()) {
      if (seen.has(row.line)) ctx.addIssue({ code: 'custom', path: ['rows', i, 'line'], message: `Line ${row.line} is sent twice` });
      seen.add(row.line);
    }
  });
export type CommitRequest = z.infer<typeof commitRequestSchema>;
