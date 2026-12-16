import { z } from 'zod';

/**
 * Cursor pagination over UUIDv7 ids (time-ordered), newest first.
 * Inserts never shift pages and no COUNT(*) is needed.
 */
export const cursorPageQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export type CursorPageQuery = z.infer<typeof cursorPageQuerySchema>;

export interface CursorPage<T> {
  readonly items: T[];
  readonly nextCursor: string | null;
}

/** Prisma args for one page: fetch one extra row to know whether there is a next page. */
export function cursorPageArgs({ cursor, limit }: CursorPageQuery) {
  return {
    take: limit + 1,
    orderBy: { id: 'desc' as const },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}

export function toCursorPage<Row extends { id: string }, T>(
  rows: Row[],
  limit: number,
  map: (row: Row) => T,
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: page.map(map),
    nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
  };
}

/**
 * Cursor page, or a numbered page when `page` is given. Numbered pages also return `total`, for
 * the frontend's "Showing 11–20 of 134" and page buttons. `limit` is the page size either way.
 * A list sorted by anything other than its default order only supports numbered pages (a cursor
 * only follows the id order); `page` wins when both are sent.
 */
export const pageQuerySchema = cursorPageQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(100_000).optional(),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

export interface Page<T> extends CursorPage<T> {
  /** Numbered pages only: rows matching the filters across all pages. */
  readonly total?: number;
  readonly page?: number;
}

/** Sort direction query parameter. */
export const sortDirSchema = z.enum(['asc', 'desc']).optional();

/** Prisma skip/take for a numbered page. */
export function offsetArgs({ page, limit }: { readonly page: number; readonly limit: number }) {
  return { skip: (page - 1) * limit, take: limit };
}

/** A numbered page from rows already cut to the page. */
export function toNumberedPage<T>(items: T[], total: number, page: number): Page<T> {
  // Numbered pages have no cursor: the client pages with `page` and `total`.
  return { items, total, page, nextCursor: null };
}

/** Comma-separated values in one query parameter, e.g. `fuelType=Gasoline,Hybrid`. */
export function csvListParam(maxItemLength: number, maxItems = 50) {
  return z
    .string()
    .max(2000)
    .transform((raw) =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= maxItemLength)
        .slice(0, maxItems),
    )
    .optional();
}
