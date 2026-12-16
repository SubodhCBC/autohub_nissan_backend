import { describe, expect, it } from 'vitest';
import { computeDashboardSummary, resolveWindow, type DashboardDataset } from './dashboard.calculator.js';
import { dashboardQuerySchema } from './dashboard.schemas.js';

describe('Dashboard calculator & query schemas', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const dayAgo = (days: number, hours = 0) => new Date(now.getTime() - days * 86_400_000 - hours * 3_600_000);
  const hoursAhead = (hours: number) => new Date(now.getTime() + hours * 3_600_000);

  const dataset: DashboardDataset = {
    dealers: [
      {
        id: 'd1',
        dealerCode: 'NZ-AKL-01',
        legalName: 'Auckland Nissan',
        location: 'Auckland',
        region: 'Auckland',
        status: 'APPROVED',
        approvedAt: dayAgo(5),
      },
      {
        id: 'd2',
        dealerCode: 'NZ-WLG-01',
        legalName: 'Wellington Motors',
        location: 'Wellington',
        region: 'Wellington',
        status: 'APPROVED',
        approvedAt: dayAgo(40),
      },
      {
        id: 'd3',
        dealerCode: 'NZ-CHC-01',
        legalName: 'Pending Dealer',
        location: 'Christchurch',
        region: 'Canterbury',
        status: 'PENDING_APPROVAL',
        approvedAt: null,
      },
    ],
    vehicles: [
      {
        id: 'v1',
        stockId: 'NIS-001',
        model: 'Note e-Power',
        grade: 'X',
        year: 2023,
        status: 'SOLD',
        publishedAt: dayAgo(10),
        listingExpiresAt: dayAgo(7),
        soldAt: dayAgo(3),
        carCostJPY: 1_500_000,
        japanLocation: 'Yokohama',
        imageCount: 1,
        firstImage: null,
      },
      {
        id: 'v2',
        stockId: 'NIS-002',
        model: 'X-Trail Hybrid',
        grade: 'G',
        year: 2022,
        status: 'SOLD',
        publishedAt: dayAgo(45),
        listingExpiresAt: dayAgo(42),
        soldAt: dayAgo(35),
        carCostJPY: 1_500_000,
        japanLocation: 'Yokohama',
        imageCount: 1,
        firstImage: null,
      },
      {
        id: 'v3',
        stockId: 'NIS-003',
        model: 'Leaf',
        grade: 'X',
        year: 2023,
        status: 'AVAILABLE',
        publishedAt: dayAgo(1),
        listingExpiresAt: hoursAhead(12),
        soldAt: null,
        carCostJPY: 1_500_000,
        japanLocation: 'Yokohama',
        imageCount: 1,
        firstImage: null,
      },
      {
        id: 'v4',
        stockId: 'NIS-004',
        model: 'Serena',
        grade: 'e-Power',
        year: 2023,
        status: 'DRAFT',
        publishedAt: null,
        listingExpiresAt: null,
        soldAt: null,
        carCostJPY: 1_500_000,
        japanLocation: 'Yokohama',
        imageCount: 1,
        firstImage: null,
      },
    ],
    purchases: [
      {
        id: 'p1',
        purchaseNumber: 'PUR-NZ-2026-001',
        dealerId: 'd1',
        purchasedAt: dayAgo(3),
        status: 'EXPORT_PREPARATION',
        totalBuyPriceNZD: 25_000,
        vehicleLabel: '2023 Nissan Note e-Power X',
        vehicleYear: 2023,
        vehicleMake: 'Nissan',
        vehicleModel: 'Note',
        stockId: 'NIS-001',
        dealerName: 'Auckland Nissan',
        lastStepCompletedAt: dayAgo(2), // >24h -> needs daily update
      },
      {
        id: 'p2',
        purchaseNumber: 'PUR-NZ-2026-002',
        dealerId: 'd2',
        purchasedAt: dayAgo(35),
        status: 'READY_FOR_COLLECTION_DELIVERY',
        totalBuyPriceNZD: 30_000,
        vehicleLabel: '2022 Nissan X-Trail Hybrid G',
        vehicleYear: 2023,
        vehicleMake: 'Nissan',
        vehicleModel: 'Note',
        stockId: 'NIS-002',
        dealerName: 'Wellington Motors',
        lastStepCompletedAt: dayAgo(20),
      },
    ],
  };

  it('computes 30D vs previous 30D KPIs, pipeline, attention queue, and endingSoon listings', () => {
    const summary = computeDashboardSummary(dataset, { preset: '30D' }, now);

    expect(summary.kpis.purchaseValueNZD).toEqual({ current: 25_000, previous: 30_000 });
    expect(summary.kpis.purchaseCount).toEqual({ current: 1, previous: 1 });
    expect(summary.kpis.deliveredCount).toEqual({ current: 0, previous: 1 });
    expect(summary.kpis.vehiclesListed).toEqual({ current: 2, previous: 1 });
    expect(summary.kpis.dealersApproved).toEqual({ current: 1, previous: 1 });
    expect(summary.kpis.activeDealers).toEqual({ current: 1, previous: 1 });
    expect(summary.kpis.sellThroughRate).toEqual({
      current: 50,
      previous: 100,
      soldCurrent: 1,
      offeredCurrent: 2,
      soldPrevious: 1,
      offeredPrevious: 1,
    });

    expect(summary.inventory).toEqual({
      liveNow: 1,
      draftCount: 1,
      pendingDealers: 1,
      returnedDealers: 0,
      approvedDealersTotal: 2,
      missingImagesCount: 0,
    });
    expect(summary.period).toMatchObject({ comparisonLabel: '30 days', timeZone: 'Pacific/Auckland' });
    expect(summary.attentionTotal).toBe(1);
    expect(summary.endingSoonCounts).toEqual({ all: 1, within6h: 0, within24h: 1 });
    expect(summary.endingSoon[0]!.totalBuyPriceNZD).toBeGreaterThan(0);

    expect(summary.monthlySeries).toHaveLength(6);
    // Months are NZ calendar months: December 2026 starts at 1 Dec 00:00 NZDT = 30 Nov 11:00 UTC.
    expect(summary.monthlySeries.at(-1)).toMatchObject({
      key: '2026-12',
      fullLabel: 'December 2026',
      from: '2026-11-30T11:00:00.000Z',
      to: '2026-12-31T11:00:00.000Z',
    });
    expect(summary.pipeline).toHaveLength(6);
    expect(summary.attentionQueue).toHaveLength(1);
    expect(summary.attentionQueue[0]).toMatchObject({
      purchaseNumber: 'PUR-NZ-2026-001',
      needsDailyUpdate: true,
    });

    expect(summary.endingSoon).toHaveLength(1);
    expect(summary.endingSoon[0]).toMatchObject({
      stockId: 'NIS-003',
      hoursRemaining: 12,
    });

    expect(summary.topDealersByValue[0]).toMatchObject({
      dealerId: 'd1',
      purchaseCount: 1,
      purchaseValueNZD: 25_000,
    });
  });

  it('validates custom date ranges cleanly', () => {
    expect(dashboardQuerySchema.parse({ preset: 'CUSTOM', from: '2026-11-01', to: '2026-12-01' })).toEqual({
      preset: 'CUSTOM',
      from: '2026-11-01',
      to: '2026-12-01',
    });

    expect(() => dashboardQuerySchema.parse({ preset: 'CUSTOM' })).toThrow(/from and to dates are required/);
    expect(() => dashboardQuerySchema.parse({ preset: 'CUSTOM', from: '2020-01-01', to: '2026-12-01' })).toThrow(/730 days/);
  });

  it('reads CUSTOM ranges as NZ calendar days, To day included, in either order', () => {
    const forward = resolveWindow({ preset: 'CUSTOM', from: '2026-12-01', to: '2026-12-14' }, now);
    const swapped = resolveWindow({ preset: 'CUSTOM', from: '2026-12-14', to: '2026-12-01' }, now);
    expect(swapped).toEqual(forward);
    expect(new Date(forward.fromMs).toISOString()).toBe('2026-11-30T11:00:00.000Z');
    expect(new Date(forward.toMs).toISOString()).toBe('2026-12-14T11:00:00.000Z');
    expect(forward).toMatchObject({ days: 14, label: '1 Dec 2026 – 14 Dec 2026', long: '14 days' });
  });
});
