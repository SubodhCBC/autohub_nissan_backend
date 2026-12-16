import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service.js';
import type { LandedPriceBreakdown } from '../pricing/pricing.types.js';
import type { DashboardDataset } from './dashboard.calculator.js';

@Injectable()
export class DashboardRepository {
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
