import { z } from 'zod';

/** Photos signed per request, and checked per completion request. */
export const MAX_DIRECT_UPLOADS_PER_REQUEST = 50;

export const createUploadUrlsSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        /** The photo's file name, e.g. `E13-051829_01.jpg` (display only; sanitised). */
        name: z.string().trim().min(1).max(255),
        contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        /** Exact size in bytes; the upload must match it. The configured upload limit applies. */
        sizeBytes: z.number().int().min(1),
      }),
    )
    .min(1)
    .max(MAX_DIRECT_UPLOADS_PER_REQUEST),
});

export type CreateUploadUrlsInput = z.infer<typeof createUploadUrlsSchema>;

export const completeUploadsSchema = z.strictObject({
  fileIds: z.array(z.uuid()).min(1).max(MAX_DIRECT_UPLOADS_PER_REQUEST),
});

export type CompleteUploadsInput = z.infer<typeof completeUploadsSchema>;
