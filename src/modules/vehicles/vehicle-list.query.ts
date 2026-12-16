import { Prisma } from '../../generated/prisma/client.js';
import { round2 } from '../pricing/pricing-calculator.js';
import type { PricingConfig } from '../pricing/pricing.types.js';
import type { VehicleFilterQuery, VehicleSortKey } from './vehicles.schemas.js';

/** Columns the free-text search covers (the frontend's catalogue search). Never `memo`. */
export const VEHICLE_SEARCH_COLUMNS = [
  'stockId',
  'vinChassis',
  'lotNo',
  'modelCode',
  'make',
  'model',
  'grade',
  'firstRegistration',
  'color',
  'fuelType',
  'transmission',
  'auctionCondition',
  'vehicleHistory',
  'japanLocation',
  'location',
] as const satisfies readonly (keyof Prisma.VehicleWhereInput)[];

/** Option filters (any of the listed values) and the column each one reads. */
export const VEHICLE_OPTION_FIELDS = [
  'model',
  'make',
  'fuelType',
  'transmission',
  'driveType',
  'auctionGrade',
  'vehicleHistory',
  'color',
  'japanLocation',
] as const;
export type VehicleOptionField = (typeof VEHICLE_OPTION_FIELDS)[number];

const HOUR_MS = 3_600_000;

/**
 * The status a person sees: an AVAILABLE vehicle whose listing has ended is WITHDRAWN (the expiry
 * worker withdraws it within minutes), and AVAILABLE means live.
 */
export function shownStatusWhere(status: string, now: Date): Prisma.VehicleWhereInput {
  switch (status) {
    case 'AVAILABLE':
      return { status: 'AVAILABLE', listingExpiresAt: { gt: now } };
    case 'WITHDRAWN':
      return { OR: [{ status: 'WITHDRAWN' }, { status: 'AVAILABLE', listingExpiresAt: { lte: now } }] };
    default:
      return { status: status as 'DRAFT' | 'SOLD' };
  }
}

/**
 * Prisma filters for a vehicle list. `except` leaves one option field out (for faceted counts);
 * `dealerView` limits to live Buy Now listings. Price limits are applied in SQL (see vehicleOrderSql).
 */
export function buildVehicleWhere(
  query: Partial<VehicleFilterQuery> & { readonly status?: string },
  options: { readonly dealerView: boolean; readonly now: Date; readonly except?: VehicleOptionField | 'status' },
): Prisma.VehicleWhereInput {
  const { now, except } = options;
  const and: Prisma.VehicleWhereInput[] = [];

  if (options.dealerView) and.push(shownStatusWhere('AVAILABLE', now));
  if (query.status && except !== 'status') and.push(shownStatusWhere(query.status, now));

  for (const field of VEHICLE_OPTION_FIELDS) {
    const values = query[field];
    if (field === except || !values?.length) continue;
    const list = field === 'auctionGrade' ? values.map((v) => v.toUpperCase()) : values;
    and.push({ [field]: { in: list, mode: 'insensitive' } });
  }

  const range = (min?: number, max?: number) => ({
    ...(min !== undefined ? { gte: min } : {}),
    ...(max !== undefined ? { lte: max } : {}),
  });
  if (query.minYear !== undefined || query.maxYear !== undefined) and.push({ year: range(query.minYear, query.maxYear) });
  if (query.minKm !== undefined || query.maxKm !== undefined) and.push({ odometerKm: range(query.minKm, query.maxKm) });
  if (query.maxHoursLeft !== undefined) {
    and.push({
      status: 'AVAILABLE',
      listingExpiresAt: { gt: now, lte: new Date(now.getTime() + query.maxHoursLeft * HOUR_MS) },
    });
  }
  if (query.from || query.to) {
    const window = {
      ...(query.from ? { gte: new Date(query.from) } : {}),
      ...(query.to ? { lt: new Date(query.to) } : {}),
    };
    and.push(query.periodBy === 'sold' ? { soldAt: window } : { publishedAt: window });
  }
  if (query.hasImages !== undefined) and.push({ images: query.hasImages ? { some: {} } : { none: {} } });
  if (query.search) {
    and.push({
      OR: VEHICLE_SEARCH_COLUMNS.map((column) => ({ [column]: { contains: query.search, mode: 'insensitive' as const } })),
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

/** Default direction per sort key, as the frontend's first click. */
export function defaultVehicleDir(sort: VehicleSortKey): 'asc' | 'desc' {
  return sort === 'vehicle' || sort === 'status' || sort === 'km' || sort === 'endingSoon' ? 'asc' : 'desc';
}

const LAST_ACTIVITY = Prisma.sql`greatest(v."sold_at", v."updated_at", v."published_at", v."withdrawn_at", v."created_at")`;

/**
 * The Total Buy Price in SQL, step for step as calculateLandedPrice (rounding to cents at each
 * step), so price sort and price limits agree with the prices the API returns. A SOLD vehicle
 * uses the price in its purchase snapshot, as the admin catalogue shows it.
 */
export function totalBuyPriceSql(config: PricingConfig): Prisma.Sql {
  const brackets = [...config.agentFeeBrackets].sort((a, b) => b.minCarCostJPY - a.minCarCostJPY);
  const lowest = brackets.at(-1)?.agentFeeJPY ?? 0;
  const agentFee =
    brackets.length > 0
      ? Prisma.sql`(CASE ${Prisma.join(
          brackets.map((b) => Prisma.sql`WHEN v."car_cost_jpy" >= ${b.minCarCostJPY} THEN ${b.agentFeeJPY}::numeric`),
          ' ',
        )} ELSE ${lowest}::numeric END)`
      : Prisma.sql`0::numeric`;
  const locationCharge =
    config.locationCharges.length > 0
      ? Prisma.sql`(CASE lower(trim(v."japan_location")) ${Prisma.join(
          config.locationCharges.map(
            (l) => Prisma.sql`WHEN ${l.location.trim().toLowerCase()} THEN ${l.chargeJPY}::numeric`,
          ),
          ' ',
        )} ELSE 0::numeric END)`
      : Prisma.sql`0::numeric`;
  const jpyPerNzd = config.jpyPerNzd > 0 ? config.jpyPerNzd : 1;
  const freight = round2(config.declaredFreightNZD);
  const items = round2(config.componentBItems.reduce((sum, item) => sum + item.amountNZD, 0));

  const fobNzd = Prisma.sql`round((v."car_cost_jpy" + ${agentFee} + ${locationCharge}) / ${jpyPerNzd}::numeric, 2)`;
  const customs = Prisma.sql`round(round(${fobNzd} + ${freight}::numeric, 2) * ${config.customsRate}::numeric, 2)`;
  const live = Prisma.sql`round(${fobNzd} + round(${freight}::numeric + ${customs} + ${items}::numeric, 2), 2)`;
  return Prisma.sql`(CASE WHEN v."status" = 'SOLD' AND p."price_snapshot" IS NOT NULL
    THEN (p."price_snapshot"->>'totalBuyPriceNZD')::numeric ELSE ${live} END)`;
}

function sortExpression(sort: VehicleSortKey, price: Prisma.Sql): Prisma.Sql {
  switch (sort) {
    case 'vehicle':
      return Prisma.sql`lower(v."make" || ' ' || v."model" || ' ' || v."year")`;
    case 'status':
      return Prisma.sql`(CASE v."status" WHEN 'AVAILABLE' THEN 0 WHEN 'DRAFT' THEN 1 WHEN 'WITHDRAWN' THEN 2 ELSE 3 END)`;
    case 'km':
      return Prisma.sql`v."odometer_km"`;
    case 'price':
      return price;
    case 'newest':
      return Prisma.sql`greatest(v."published_at", v."updated_at", v."created_at")`;
    case 'endingSoon':
      return Prisma.sql`v."listing_expires_at"`;
    case 'updated':
    case 'default':
      return LAST_ACTIVITY;
  }
}

/**
 * One numbered page of the vehicles in `ids` (already filtered by Prisma and RLS), ordered by
 * `sort`, with the price limits applied; the latest activity breaks ties.
 */
export function vehiclePageSql(args: {
  readonly ids: readonly string[];
  readonly sort: VehicleSortKey;
  readonly dir: 'asc' | 'desc';
  readonly minPrice?: number;
  readonly maxPrice?: number;
  readonly pricing: PricingConfig;
  readonly offset: number;
  readonly limit: number;
}): Prisma.Sql {
  const price = totalBuyPriceSql(args.pricing);
  const direction = Prisma.raw(args.dir === 'asc' ? 'ASC' : 'DESC');
  const nulls = Prisma.raw(args.dir === 'asc' ? 'NULLS LAST' : 'NULLS FIRST');
  const priceLimits = [
    ...(args.minPrice !== undefined ? [Prisma.sql`${price} >= ${args.minPrice}::numeric`] : []),
    ...(args.maxPrice !== undefined ? [Prisma.sql`${price} <= ${args.maxPrice}::numeric`] : []),
  ];
  const where = Prisma.join(
    [Prisma.sql`v."id" = ANY(${args.ids as string[]}::uuid[])`, ...priceLimits],
    ' AND ',
  );
  return Prisma.sql`
    SELECT v."id", count(*) OVER()::int AS "total"
      FROM "vehicles" v
      LEFT JOIN "purchases" p ON p."vehicle_id" = v."id"
     WHERE ${where}
     ORDER BY ${sortExpression(args.sort, price)} ${direction} ${nulls}, ${LAST_ACTIVITY} DESC, v."id" DESC
     LIMIT ${args.limit} OFFSET ${args.offset}`;
}
