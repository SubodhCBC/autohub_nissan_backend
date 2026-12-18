import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service.js';
import type { LandedPriceBreakdown } from '../pricing/pricing.types.js';
import type { DashboardDataset, DashboardMembers } from './dashboard.calculator.js';

@Injectable()
export class DashboardRepository {
  /**
   * Dealer users by Buy Now access, counted in the database (see `DashboardMembers` for the
   * rules). Pending-activation users, and dealerships not yet (or never) approved, are left out.
   */
  async memberCounts(tx: Tx): Promise<DashboardMembers> {
    const [row] = await tx.$queryRaw<{ active: number; restricted: number; suspended: number }[]>`
      SELECT count(*) FILTER (WHERE x.bucket = 'active')::int     AS "active",
             count(*) FILTER (WHERE x.bucket = 'restricted')::int AS "restricted",
             count(*) FILTER (WHERE x.bucket = 'suspended')::int  AS "suspended"
        FROM (
          SELECT CASE
                   WHEN u."status" = 'SUSPENDED' OR d."status" = 'SUSPENDED' THEN 'suspended'
                   WHEN d."purchasing_stopped_at" IS NOT NULL
                     OR EXISTS (SELECT 1 FROM "dealer_user_restrictions" r
                                 WHERE r."dealer_id" = u."dealer_id" AND r."email" = u."email") THEN 'restricted'
                   ELSE 'active'
                 END AS bucket
            FROM "users" u
            JOIN "dealers" d ON d."id" = u."dealer_id"
           WHERE u."role" = 'DEALER'
             AND u."status" IN ('ACTIVE', 'SUSPENDED')
             AND d."status" IN ('APPROVED', 'SUSPENDED')
        ) x`;
    const active = row?.active ?? 0;
    const restricted = row?.restricted ?? 0;
    const suspended = row?.suspended ?? 0;
    return { total: active + restricted + suspended, active, restricted, suspended };
  }

  async loadDataset(tx: Tx): Promise<DashboardDataset> {
    // Sequential on purpose: one transaction is one connection, so parallel queries only queue up.
    const purchases = await tx.purchase.findMany({
      select: {
        id: true,
        purchaseNumber: true,
        dealerId: true,
        purchasedAt: true,
        status: true,
        priceSnapshot: true,
        vehicle: {
          select: {
            stockId: true,
            year: true,
            make: true,
            model: true,
            grade: true,
          },
        },
        dealer: { select: { legalName: true } },
        statusHistory: {
          where: { completedAt: { not: null } },
          select: { completedAt: true },
          orderBy: { stepOrder: 'desc' },
          take: 1,
        },
      },
    });
    const vehicles = await tx.vehicle.findMany({
      select: {
        id: true,
        stockId: true,
        model: true,
        grade: true,
        year: true,
        status: true,
        publishedAt: true,
        listingExpiresAt: true,
        soldAt: true,
        carCostJPY: true,
        japanLocation: true,
        _count: { select: { images: true } },
        images: { orderBy: { sortOrder: 'asc' }, take: 1, select: { storedFileId: true, externalUrl: true } },
      },
    });
    const dealers = await tx.dealer.findMany({
      select: {
        id: true,
        dealerCode: true,
        legalName: true,
        location: true,
        region: true,
        status: true,
        approvedAt: true,
      },
    });

    return {
      purchases: purchases.map((p) => {
        const snapshot = p.priceSnapshot as Partial<LandedPriceBreakdown> | null;
        return {
          id: p.id,
          purchaseNumber: p.purchaseNumber,
          dealerId: p.dealerId,
          purchasedAt: p.purchasedAt,
          status: p.status,
          totalBuyPriceNZD: typeof snapshot?.totalBuyPriceNZD === 'number' ? snapshot.totalBuyPriceNZD : 0,
          vehicleLabel: `${p.vehicle.year} ${p.vehicle.make} ${p.vehicle.model} ${p.vehicle.grade}`.trim(),
          vehicleYear: p.vehicle.year,
          vehicleMake: p.vehicle.make,
          vehicleModel: p.vehicle.model,
          stockId: p.vehicle.stockId,
          dealerName: p.dealer.legalName,
          lastStepCompletedAt: p.statusHistory[0]?.completedAt ?? null,
        };
      }),
      vehicles: vehicles.map(({ _count, images, ...v }) => ({
        ...v,
        imageCount: _count.images,
        firstImage: images[0] ?? null,
      })),
      dealers,
    };
  }
}
