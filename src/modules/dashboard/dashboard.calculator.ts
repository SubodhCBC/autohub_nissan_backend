import { formatNzDay, NZ_TIME_ZONE, nzMidnight, nzMidnightOfIsoDate, nzParts } from '../../common/time/nz-time.js';
import { calculateLandedPrice, round2 } from '../pricing/pricing-calculator.js';
import type { PricingConfig } from '../pricing/pricing.types.js';
import { PURCHASE_STATUS_STEPS } from '../purchases/purchase-flow.js';
import type { PurchaseStatus, DealerStatus, VehicleStatus } from '../../generated/prisma/enums.js';
import type { DashboardQuery } from './dashboard.schemas.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const PRESET_DAYS: Record<
  '7D' | '30D' | '90D' | '12M',
  { readonly days: number; readonly label: string; readonly long: string }
> = {
  '7D': { days: 7, label: 'Last 7 days', long: '7 days' },
  '30D': { days: 30, label: 'Last 30 days', long: '30 days' },
  '90D': { days: 90, label: 'Last 90 days', long: '90 days' },
  '12M': { days: 365, label: 'Last 12 months', long: '12 months' },
};

/** Ending-soon rows returned (soonest first); the counts below cover every live listing. */
const ENDING_SOON_LIMIT = 200;

export interface DashboardPurchaseInput {
  readonly id: string;
  readonly purchaseNumber: string;
  readonly dealerId: string;
  readonly purchasedAt: Date;
  readonly status: PurchaseStatus;
  readonly totalBuyPriceNZD: number;
  readonly vehicleLabel: string;
  readonly vehicleYear: number;
  readonly vehicleMake: string;
  readonly vehicleModel: string;
  readonly stockId: string;
  readonly dealerName: string;
  readonly lastStepCompletedAt: Date | null;
}

export interface DashboardVehicleInput {
  readonly id: string;
  readonly stockId: string;
  readonly model: string;
  readonly grade: string;
  readonly year: number;
  readonly status: VehicleStatus;
  readonly publishedAt: Date | null;
  readonly listingExpiresAt: Date | null;
  readonly soldAt: Date | null;
  readonly carCostJPY: number;
  readonly japanLocation: string | null;
  readonly imageCount: number;
  /** First photo: the stored file (to sign a URL for) or an external link. */
  readonly firstImage: { readonly storedFileId: string | null; readonly externalUrl: string | null } | null;
}

export interface DashboardDealerInput {
  readonly id: string;
  readonly dealerCode: string;
  readonly legalName: string;
  readonly location: string;
  readonly region: string;
  readonly status: DealerStatus;
  readonly approvedAt: Date | null;
}

export interface DashboardDataset {
  readonly purchases: readonly DashboardPurchaseInput[];
  readonly vehicles: readonly DashboardVehicleInput[];
  readonly dealers: readonly DashboardDealerInput[];
}

export interface PeriodComparison {
  readonly current: number;
  readonly previous: number;
}

export interface TopDealerStat {
  readonly dealerId: string;
  readonly dealerCode: string;
  readonly legalTradingName: string;
  readonly location: string;
  readonly region: string;
  readonly purchaseCount: number;
  readonly purchaseValueNZD: number;
}

/**
 * Dealer users (role DEALER, signed in at least once) at an approved or suspended dealership, each
 * in one bucket, checked in this order: suspended (the user or the dealership), restricted (the
 * dealership's purchases stopped, or the user's own restriction), active.
 */
export interface DashboardMembers {
  readonly total: number;
  readonly active: number;
  readonly restricted: number;
  readonly suspended: number;
}

export interface DashboardSummaryResponse {
  readonly generatedAt: string;
  readonly period: {
    readonly preset: DashboardQuery['preset'];
    readonly label: string;
    /** For "vs previous …" and the CSV header, e.g. "30 days", "12 months". */
    readonly comparisonLabel: string;
    readonly from: string;
    readonly to: string;
    readonly previousFrom: string;
    readonly previousTo: string;
    readonly days: number;
    /** Day and month boundaries are New Zealand time. */
    readonly timeZone: string;
  };
  readonly kpis: {
    readonly purchaseValueNZD: PeriodComparison;
    readonly purchaseCount: PeriodComparison;
    readonly deliveredCount: PeriodComparison;
    readonly inProgressCount: PeriodComparison;
    readonly vehiclesListed: PeriodComparison;
    readonly dealersApproved: PeriodComparison;
    readonly sellThroughRate: {
      readonly current: number;
      readonly previous: number;
      readonly soldCurrent: number;
      readonly offeredCurrent: number;
      readonly soldPrevious: number;
      readonly offeredPrevious: number;
    };
    readonly activeDealers: PeriodComparison;
  };
  readonly inventory: {
    readonly liveNow: number;
    readonly draftCount: number;
    readonly pendingDealers: number;
    readonly returnedDealers: number;
    readonly approvedDealersTotal: number;
    /** Vehicles with no photo. */
    readonly missingImagesCount: number;
  };
  /** Dealer users by Buy Now access, right now (not the period). */
  readonly members: DashboardMembers;
  readonly monthlySeries: readonly {
    readonly key: string;
    readonly label: string;
    readonly fullLabel: string;
    /** The month's NZ calendar bounds, `[from, to)`: open the lists for one bar with these. */
    readonly from: string;
    readonly to: string;
    readonly purchaseValueNZD: number;
    readonly purchaseCount: number;
    readonly vehiclesListed: number;
    readonly dealersApproved: number;
    readonly sellThroughRate: number;
  }[];
  readonly pipeline: readonly {
    readonly order: number;
    readonly status: PurchaseStatus;
    readonly label: string;
    readonly count: number;
  }[];
  readonly attentionQueue: readonly {
    readonly purchaseId: string;
    readonly purchaseNumber: string;
    readonly status: PurchaseStatus;
    readonly vehicleLabel: string;
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly stockId: string;
    readonly dealerName: string;
    readonly lastActivityAt: string;
    readonly needsDailyUpdate: boolean;
  }[];
  /** Purchases needing an update in all (the list above is capped at 20). */
  readonly attentionTotal: number;
  readonly endingSoon: readonly {
    readonly id: string;
    readonly stockId: string;
    readonly model: string;
    readonly grade: string;
    readonly year: number;
    readonly listingExpiresAt: string;
    readonly hoursRemaining: number;
    /** Current Total Buy Price (Components A + B). */
    readonly totalBuyPriceNZD: number;
    /** First photo: a 5-minute signed URL or an external link; null when there is none to show. */
    readonly imageUrl: string | null;
  }[];
  readonly endingSoonCounts: {
    readonly all: number;
    readonly within6h: number;
    readonly within24h: number;
  };
  readonly topDealersByCount: readonly TopDealerStat[];
  readonly topDealersByValue: readonly TopDealerStat[];
}

function inRange(date: Date | null | undefined, fromMs: number, toMs: number): boolean {
  if (!date) return false;
  const t = date.getTime();
  return t >= fromMs && t < toMs;
}

function sellStats(vehicles: readonly DashboardVehicleInput[], fromMs: number, toMs: number) {
  let sold = 0;
  let offered = 0;
  for (const v of vehicles) {
    const soldHere = inRange(v.soldAt, fromMs, toMs);
    if (soldHere) sold += 1;
    const wasOnOffer =
      soldHere ||
      (v.status !== 'DRAFT' &&
        v.publishedAt !== null &&
        v.publishedAt.getTime() < toMs &&
        (!v.soldAt || v.soldAt.getTime() >= fromMs));
    if (wasOnOffer) offered += 1;
  }
  return { sold, offered, rate: offered > 0 ? round2((sold / offered) * 100) : 0 };
}

function approvedCount(dealers: readonly DashboardDealerInput[], fromMs: number, toMs: number): number {
  let count = 0;
  for (const d of dealers) {
    if ((d.status === 'APPROVED' || d.status === 'SUSPENDED') && inRange(d.approvedAt, fromMs, toMs)) {
      count += 1;
    }
  }
  return count;
}

function sliceWindow(dataset: DashboardDataset, fromMs: number, toMs: number) {
  const windowPurchases = dataset.purchases.filter((p) => inRange(p.purchasedAt, fromMs, toMs));
  const value = round2(windowPurchases.reduce((sum, p) => sum + p.totalBuyPriceNZD, 0));
  const delivered = windowPurchases.filter((p) => p.status === 'READY_FOR_COLLECTION_DELIVERY').length;
  const listed = dataset.vehicles.filter((v) => inRange(v.publishedAt, fromMs, toMs)).length;
  const approved = approvedCount(dataset.dealers, fromMs, toMs);
  const sell = sellStats(dataset.vehicles, fromMs, toMs);
  const activeDealers = new Set(windowPurchases.map((p) => p.dealerId)).size;

  return {
    purchases: windowPurchases,
    value,
    count: windowPurchases.length,
    delivered,
    inProgress: windowPurchases.length - delivered,
    listed,
    approved,
    sell,
    activeDealers,
  };
}

export function resolveWindow(query: DashboardQuery, now: Date) {
  const nowMs = now.getTime();
  if (query.preset === 'CUSTOM' && query.from && query.to) {
    // NZ calendar days, the To day included; dates given in the wrong order are swapped (as the portal does).
    const [first, last] = query.from <= query.to ? [query.from, query.to] : [query.to, query.from];
    const fromMs = nzMidnightOfIsoDate(first);
    const lastDay = nzParts(nzMidnightOfIsoDate(last) + 12 * HOUR_MS);
    const toMs = nzMidnight(lastDay.year, lastDay.month, lastDay.day + 1);
    const days = Math.max(1, Math.round((toMs - fromMs) / DAY_MS));
    return {
      fromMs,
      toMs,
      previousFromMs: fromMs - (toMs - fromMs),
      previousToMs: fromMs,
      days,
      label: `${formatNzDay(fromMs)} – ${formatNzDay(toMs - DAY_MS / 2)}`,
      long: `${days} ${days === 1 ? 'day' : 'days'}`,
    };
  }

  const presetKey = query.preset === 'CUSTOM' ? '30D' : query.preset;
  const spec = PRESET_DAYS[presetKey];
  const fromMs = nowMs - spec.days * DAY_MS;
  return {
    fromMs,
    toMs: nowMs,
    previousFromMs: fromMs - spec.days * DAY_MS,
    previousToMs: fromMs,
    days: spec.days,
    label: spec.label,
    long: spec.long,
  };
}

export function computeDashboardSummary(
  dataset: DashboardDataset,
  query: DashboardQuery,
  now: Date = new Date(),
  pricing?: PricingConfig,
): Omit<DashboardSummaryResponse, 'members'> {
  const nowMs = now.getTime();
  const win = resolveWindow(query, now);
  const cur = sliceWindow(dataset, win.fromMs, win.toMs);
  const prev = sliceWindow(dataset, win.previousFromMs, win.previousToMs);

  // Calendar months in NZ time, ending with the month the window ends in.
  const end = nzParts(win.toMs - 1);
  const start = nzParts(win.fromMs);
  const spanMonths = (end.year - start.year) * 12 + (end.month - start.month) + 1;
  const monthCount = Math.min(12, Math.max(6, spanMonths));

  const shortMonthFmt = new Intl.DateTimeFormat('en-NZ', { month: 'short', timeZone: NZ_TIME_ZONE });
  const fullMonthFmt = new Intl.DateTimeFormat('en-NZ', { month: 'long', year: 'numeric', timeZone: NZ_TIME_ZONE });

  const monthlySeries = Array.from({ length: monthCount }, (_, index) => {
    const a = nzMidnight(end.year, end.month - (monthCount - 1 - index), 1);
    const b = nzMidnight(end.year, end.month - (monthCount - 1 - index) + 1, 1);
    const first = nzParts(a);
    const monthSlice = sliceWindow(dataset, a, b);

    return {
      key: `${first.year}-${String(first.month + 1).padStart(2, '0')}`,
      label: shortMonthFmt.format(new Date(a)),
      fullLabel: fullMonthFmt.format(new Date(a)),
      from: new Date(a).toISOString(),
      to: new Date(b).toISOString(),
      purchaseValueNZD: monthSlice.value,
      purchaseCount: monthSlice.count,
      vehiclesListed: monthSlice.listed,
      dealersApproved: monthSlice.approved,
      sellThroughRate: monthSlice.sell.rate,
    };
  });

  const liveVehicles = dataset.vehicles.filter(
    (v) => v.status === 'AVAILABLE' && v.listingExpiresAt !== null && v.listingExpiresAt.getTime() > nowMs,
  );
  const draftCount = dataset.vehicles.filter((v) => v.status === 'DRAFT').length;
  const pendingDealers = dataset.dealers.filter((d) => d.status === 'PENDING_APPROVAL').length;
  const returnedDealers = dataset.dealers.filter((d) => d.status === 'RETURNED_FOR_INFO').length;
  const approvedDealersTotal = dataset.dealers.filter((d) => d.status === 'APPROVED' || d.status === 'SUSPENDED').length;

  const pipeline = PURCHASE_STATUS_STEPS.map((step) => ({
    order: step.order,
    status: step.status,
    label: step.label,
    count: dataset.purchases.filter((p) => p.status === step.status).length,
  }));

  const attentionQueue = dataset.purchases
    .filter((p) => p.status !== 'READY_FOR_COLLECTION_DELIVERY')
    .map((p) => {
      const lastActivity =
        p.lastStepCompletedAt && p.lastStepCompletedAt.getTime() > p.purchasedAt.getTime()
          ? p.lastStepCompletedAt
          : p.purchasedAt;
      return {
        purchaseId: p.id,
        purchaseNumber: p.purchaseNumber,
        status: p.status,
        vehicleLabel: p.vehicleLabel,
        year: p.vehicleYear,
        make: p.vehicleMake,
        model: p.vehicleModel,
        stockId: p.stockId,
        dealerName: p.dealerName,
        lastActivityAt: lastActivity.toISOString(),
        lastActivityMs: lastActivity.getTime(),
        needsDailyUpdate: nowMs - lastActivity.getTime() > 24 * HOUR_MS,
      };
    })
    .filter((item) => item.needsDailyUpdate)
    .sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  const attentionTotal = attentionQueue.length;
  const attentionTop = attentionQueue.slice(0, 20).map(({ lastActivityMs: _drop, ...rest }) => rest);

  const hoursLeft = (v: DashboardVehicleInput) => (v.listingExpiresAt!.getTime() - nowMs) / HOUR_MS;
  const endingSoon = liveVehicles
    .slice()
    .sort((a, b) => a.listingExpiresAt!.getTime() - b.listingExpiresAt!.getTime())
    .slice(0, ENDING_SOON_LIMIT)
    .map((v) => ({
      id: v.id,
      stockId: v.stockId,
      model: v.model,
      grade: v.grade,
      year: v.year,
      listingExpiresAt: v.listingExpiresAt!.toISOString(),
      hoursRemaining: round2(hoursLeft(v)),
      totalBuyPriceNZD: calculateLandedPrice(v.carCostJPY, v.japanLocation, pricing, now).totalBuyPriceNZD,
      imageUrl: v.firstImage?.externalUrl ?? null,
    }));
  const endingSoonCounts = {
    all: liveVehicles.length,
    within6h: liveVehicles.filter((v) => hoursLeft(v) < 6).length,
    within24h: liveVehicles.filter((v) => hoursLeft(v) < 24).length,
  };

  const purchasesByDealer = new Map<string, { count: number; value: number }>();
  for (const p of cur.purchases) {
    const existing = purchasesByDealer.get(p.dealerId) ?? { count: 0, value: 0 };
    purchasesByDealer.set(p.dealerId, {
      count: existing.count + 1,
      value: round2(existing.value + p.totalBuyPriceNZD),
    });
  }

  const dealerStats: TopDealerStat[] = dataset.dealers
    .filter((d) => d.status === 'APPROVED')
    .map((d) => {
      const stat = purchasesByDealer.get(d.id) ?? { count: 0, value: 0 };
      return {
        dealerId: d.id,
        dealerCode: d.dealerCode,
        legalTradingName: d.legalName,
        location: d.location,
        region: d.region,
        purchaseCount: stat.count,
        purchaseValueNZD: stat.value,
      };
    });

  const topDealersByCount = dealerStats
    .slice()
    .sort(
      (a, b) =>
        b.purchaseCount - a.purchaseCount ||
        b.purchaseValueNZD - a.purchaseValueNZD ||
        a.legalTradingName.localeCompare(b.legalTradingName),
    )
    .slice(0, 5);

  const topDealersByValue = dealerStats
    .slice()
    .sort(
      (a, b) =>
        b.purchaseValueNZD - a.purchaseValueNZD ||
        b.purchaseCount - a.purchaseCount ||
        a.legalTradingName.localeCompare(b.legalTradingName),
    )
    .slice(0, 5);

  return {
    generatedAt: now.toISOString(),
    period: {
      preset: query.preset,
      label: win.label,
      comparisonLabel: win.long,
      from: new Date(win.fromMs).toISOString(),
      to: new Date(win.toMs).toISOString(),
      previousFrom: new Date(win.previousFromMs).toISOString(),
      previousTo: new Date(win.previousToMs).toISOString(),
      days: win.days,
      timeZone: NZ_TIME_ZONE,
    },
    kpis: {
      purchaseValueNZD: { current: cur.value, previous: prev.value },
      purchaseCount: { current: cur.count, previous: prev.count },
      deliveredCount: { current: cur.delivered, previous: prev.delivered },
      inProgressCount: { current: cur.inProgress, previous: prev.inProgress },
      vehiclesListed: { current: cur.listed, previous: prev.listed },
      dealersApproved: { current: cur.approved, previous: prev.approved },
      sellThroughRate: {
        current: cur.sell.rate,
        previous: prev.sell.rate,
        soldCurrent: cur.sell.sold,
        offeredCurrent: cur.sell.offered,
        soldPrevious: prev.sell.sold,
        offeredPrevious: prev.sell.offered,
      },
      activeDealers: { current: cur.activeDealers, previous: prev.activeDealers },
    },
    inventory: {
      liveNow: liveVehicles.length,
      draftCount,
      pendingDealers,
      returnedDealers,
      approvedDealersTotal,
      missingImagesCount: dataset.vehicles.filter((v) => v.imageCount === 0).length,
    },
    monthlySeries,
    pipeline,
    attentionQueue: attentionTop,
    attentionTotal,
    endingSoon,
    endingSoonCounts,
    topDealersByCount,
    topDealersByValue,
  };
}
