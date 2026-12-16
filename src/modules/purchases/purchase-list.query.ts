import { Prisma } from '../../generated/prisma/client.js';
import type { PurchaseFilterQuery, PurchaseSortKey, PurchaseView } from './purchases.schemas.js';

const DAY_MS = 24 * 3_600_000;
const DELIVERED = 'READY_FOR_COLLECTION_DELIVERY' as const;
const STAGE_ORDER = [
  'PURCHASE_CONFIRMED',
  'EXPORT_PREPARATION',
  'VESSEL_BOOKED',
  'ARRIVED_NZ',
  'AT_COMPLIANCE',
  'READY_FOR_COLLECTION_DELIVERY',
] as const;

const contains = (term: string) => ({ contains: term, mode: 'insensitive' as const });

/**
 * View tab filter. `heiwaRules`: Heiwa Auto's "Needs attention" is a purchase still waiting at
 * PURCHASE_CONFIRMED; everyone else's is an undelivered purchase with no status update for 24 h.
 */
export function purchaseViewWhere(view: PurchaseView, heiwaRules: boolean, now: Date): Prisma.PurchaseWhereInput {
  if (view === 'DELIVERED') return { status: DELIVERED };
  const overdue: Prisma.PurchaseWhereInput = heiwaRules
    ? { status: 'PURCHASE_CONFIRMED' }
    : {
        status: { not: DELIVERED },
        purchasedAt: { lte: new Date(now.getTime() - DAY_MS) },
        statusHistory: { none: { completedAt: { gt: new Date(now.getTime() - DAY_MS) } } },
      };
  return view === 'ATTENTION' ? overdue : { AND: [{ status: { not: DELIVERED } }, { NOT: overdue }] };
}

/**
 * Prisma filters for a purchase list. `except` leaves out the status or the view (for counts).
 * `showDealer`: staff and Heiwa Auto also search the dealer's name, code, location and region.
 */
export function buildPurchaseWhere(
  query: PurchaseFilterQuery,
  options: {
    readonly now: Date;
    readonly heiwaRules: boolean;
    readonly showDealer: boolean;
    readonly except?: 'status' | 'view' | 'both';
  },
): Prisma.PurchaseWhereInput {
  const { now, except } = options;
  const and: Prisma.PurchaseWhereInput[] = [];

  if (query.status && except !== 'status' && except !== 'both') and.push({ status: query.status });
  if (query.view && except !== 'view' && except !== 'both') and.push(purchaseViewWhere(query.view, options.heiwaRules, now));
  if (query.dealerId?.length) and.push({ dealerId: { in: query.dealerId } });
  if (query.from || query.to) {
    and.push({
      purchasedAt: {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lt: new Date(query.to) } : {}),
      },
    });
  }
  if (query.invoiceNeeded !== undefined) {
    const needed: Prisma.PurchaseWhereInput = { status: 'PURCHASE_CONFIRMED', documents: { none: {} } };
    and.push(query.invoiceNeeded ? needed : { NOT: needed });
  }
  if (query.hasInvoice !== undefined) {
    const invoice = { docType: { in: ['INVOICE_A_B', 'INVOICE_C'] as ('INVOICE_A_B' | 'INVOICE_C')[] } };
    and.push({ documents: query.hasInvoice ? { some: invoice } : { none: invoice } });
  }
  if (query.model?.length) and.push({ vehicle: { is: { model: { in: query.model, mode: 'insensitive' } } } });
  if (query.minYear !== undefined || query.maxYear !== undefined) {
    and.push({
      vehicle: {
        is: {
          year: {
            ...(query.minYear !== undefined ? { gte: query.minYear } : {}),
            ...(query.maxYear !== undefined ? { lte: query.maxYear } : {}),
          },
        },
      },
    });
  }
  if (query.fulfilment?.length) {
    and.push({ fulfilment: { in: query.fulfilment as ('SELF_COLLECTION' | 'AUTOHUB_DELIVERY')[] } });
  }
  if (query.region?.length) and.push({ dealer: { is: { region: { in: query.region, mode: 'insensitive' } } } });
  if (query.buyer?.length) and.push({ purchasedBy: { is: { fullName: { in: query.buyer, mode: 'insensitive' } } } });

  const terms = (query.search ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  for (const term of terms) {
    const year = /^\d{4}$/.test(term) ? Number(term) : null;
    and.push({
      OR: [
        { purchaseNumber: contains(term) },
        { vesselName: contains(term) },
        ...(['make', 'model', 'grade', 'stockId', 'vinChassis'] as const).map((field) => ({
          vehicle: { is: { [field]: contains(term) } },
        })),
        ...(year !== null ? [{ vehicle: { is: { year } } }] : []),
        { purchasedBy: { is: { fullName: contains(term) } } },
        ...(options.showDealer
          ? (['legalName', 'dealerCode', 'location', 'region'] as const).map((field) => ({
              dealer: { is: { [field]: contains(term) } },
            }))
          : []),
      ],
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

export function defaultPurchaseDir(sort: PurchaseSortKey): 'asc' | 'desc' {
  return sort === 'vehicle' || sort === 'dealer' || sort === 'fulfilment' ? 'asc' : 'desc';
}

function sortExpression(sort: PurchaseSortKey): Prisma.Sql {
  switch (sort) {
    case 'vehicle':
      return Prisma.sql`lower(v."make" || ' ' || v."model" || ' ' || v."year")`;
    case 'dealer':
      return Prisma.sql`lower(d."legal_name")`;
    case 'stage':
      return Prisma.sql`array_position(${[...STAGE_ORDER]}::text[], p."status"::text)`;
    case 'price':
      return Prisma.sql`(p."price_snapshot"->>'totalBuyPriceNZD')::numeric`;
    case 'fob':
      return Prisma.sql`(p."price_snapshot"->>'fobJPY')::numeric`;
    case 'fulfilment':
      return Prisma.sql`p."fulfilment"::text`;
    case 'eta':
      return Prisma.sql`p."eta_date"`;
    case 'purchased':
    case 'default':
      return Prisma.sql`p."purchased_at"`;
  }
}

/** One numbered page of the purchases in `ids` (already filtered), ordered by `sort`. */
export function purchasePageSql(args: {
  readonly ids: readonly string[];
  readonly sort: PurchaseSortKey;
  readonly dir: 'asc' | 'desc';
  readonly minPrice?: number;
  readonly maxPrice?: number;
  readonly offset: number;
  readonly limit: number;
}): Prisma.Sql {
  const price = Prisma.sql`(p."price_snapshot"->>'totalBuyPriceNZD')::numeric`;
  const direction = Prisma.raw(args.dir === 'asc' ? 'ASC' : 'DESC');
  // A missing ETA ("TBC") sorts after every date ascending and before them descending.
  const nulls = Prisma.raw(args.dir === 'asc' ? 'NULLS LAST' : 'NULLS FIRST');
  const where = Prisma.join(
    [
      Prisma.sql`p."id" = ANY(${args.ids as string[]}::uuid[])`,
      ...(args.minPrice !== undefined ? [Prisma.sql`${price} >= ${args.minPrice}::numeric`] : []),
      ...(args.maxPrice !== undefined ? [Prisma.sql`${price} <= ${args.maxPrice}::numeric`] : []),
    ],
    ' AND ',
  );
  return Prisma.sql`
    SELECT p."id", count(*) OVER()::int AS "total"
      FROM "purchases" p
      LEFT JOIN "vehicles" v ON v."id" = p."vehicle_id"
      LEFT JOIN "dealers" d ON d."id" = p."dealer_id"
     WHERE ${where}
     ORDER BY ${sortExpression(args.sort)} ${direction} ${nulls}, p."purchased_at" DESC, p."id" DESC
     LIMIT ${args.limit} OFFSET ${args.offset}`;
}
