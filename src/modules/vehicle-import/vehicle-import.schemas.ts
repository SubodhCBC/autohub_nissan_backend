import { z } from 'zod';
import { pageQuerySchema } from '../../common/http/pagination.js';
import { MAX_ZIP_ENTRIES } from './nfs-photos.js';
import { BATCH_NAME } from './vehicle-import.service.js';

/** Section 1: upload date, underscore, B + two-digit batch number. */
export const batchNameSchema = z.string().regex(BATCH_NAME, 'must be a batch folder name such as 2026-12-16_B01');

/** The text fields of POST /vehicle-imports (multipart). */
export const runImportFieldsSchema = z.strictObject({ batchName: batchNameSchema });
export type RunImportFields = z.infer<typeof runImportFieldsSchema>;

/**
 * The `photos` part of POST /vehicle-imports: a JSON file listing every entry of the batch's photo
 * zip file(s), as the browser read them, with the stored file id of each photo it uploaded.
 * Entries it did not upload (folders, other files, photos for rows the check rejected) have none.
 */
export const photoManifestSchema = z.strictObject({
  entries: z
    .array(
      z.strictObject({
        zipName: z.string().min(1).max(255),
        /** Path inside the zip, forward slashes; folders end with `/`. */
        name: z.string().min(1).max(1024),
        size: z.number().int().min(0),
        fileId: z.uuid().nullable(),
      }),
    )
    .max(MAX_ZIP_ENTRIES),
});
export type PhotoManifest = z.infer<typeof photoManifestSchema>;

export const importBatchIdParamSchema = z.uuid();

export const listImportBatchesQuerySchema = pageQuerySchema;
export type ListImportBatchesQuery = z.infer<typeof listImportBatchesQuerySchema>;
