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
