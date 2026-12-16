import { z } from 'zod';

/** Most search words used; more are ignored by the frontend's quick search too. */
export const MAX_SEARCH_TERMS = 8;

export const globalSearchQuerySchema = z.strictObject({
  /** Words separated by spaces; every word must appear in one of a record's searchable fields. */
  q: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .transform((q) =>
      q
        .toLowerCase()
        .split(/\s+/)
        .filter((term) => term.length > 0)
        .slice(0, MAX_SEARCH_TERMS),
    ),
  /** Results per group (vehicles, purchases, dealers). */
  limit: z.coerce.number().int().min(1).max(20).default(6),
});

export type GlobalSearchQuery = z.infer<typeof globalSearchQuerySchema>;
