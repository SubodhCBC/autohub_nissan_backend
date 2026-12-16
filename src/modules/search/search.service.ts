import { Injectable } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { DealerStatus, VehicleStatus } from '../../generated/prisma/enums.js';
import { hasPermission, Permission } from '../authorization/permissions.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { LandedPriceBreakdown } from '../pricing/pricing.types.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import type {
  GlobalSearchResponse,
  SearchDealerHit,
  SearchPurchaseHit,
  SearchVehicleHit,
} from './search.response.js';
import type { GlobalSearchQuery } from './search.schemas.js';

const IMAGE_URL_TTL_SECONDS = 300;

/** Vehicle columns searched for staff (same as the frontend's quick search). Never `memo`. */
const STAFF_VEHICLE_FIELDS = ['make', 'model', 'modelCode', 'grade', 'stockId', 'vinChassis', 'lotNo'] as const;
/** Vehicle columns searched on live listings for dealers. */
const DEALER_VEHICLE_FIELDS = [
  'make',
  'model',
  'modelCode',
  'grade',
  'stockId',
  'vinChassis',
  'color',
  'fuelType',
  'transmission',
  'auctionCondition',
] as const;
const PURCHASE_VEHICLE_FIELDS = ['make', 'model', 'grade', 'stockId', 'vinChassis'] as const;
const DEALER_FIELDS = [
  'legalName',
  'dealerCode',
  'location',
  'region',
  'primaryContactName',
  'primaryContactEmail',
] as const;

const contains = (term: string) => ({ contains: term, mode: 'insensitive' as const });
const yearOf = (term: string) => (/^\d{4}$/.test(term) ? Number(term) : null);
/** Enum values whose text contains the term, as the frontend matches "avail" to AVAILABLE. */
const enumHits = <T extends string>(values: Record<string, T>, term: string) =>
  Object.values(values).filter((value) => value.toLowerCase().includes(term));

const vehicleSelect = {
  id: true,
  stockId: true,
  vinChassis: true,
  year: true,
  make: true,
  model: true,
  grade: true,
  odometerKm: true,
  status: true,
  carCostJPY: true,
  japanLocation: true,
  updatedAt: true,
  images: {
    orderBy: { sortOrder: 'asc' as const },
    take: 1,
    select: {
      externalUrl: true,
      storedFile: { select: { status: true, container: true, blobName: true, originalName: true } },
    },
  },
} satisfies Prisma.VehicleSelect;

type VehicleRow = Prisma.VehicleGetPayload<{ select: typeof vehicleSelect }>;

/**
 * Header quick search across vehicles, purchases and dealers. Runs as the current user, so RLS
 * decides which rows exist; permissions decide which groups are searched at all.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly db: DatabaseService,
    private readonly settings: SettingsService,
    private readonly pricing: PricingService,
    private readonly storage: BlobStorageService,
  ) {}

  async search({ q: terms, limit }: GlobalSearchQuery): Promise<GlobalSearchResponse> {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('SearchService requires an authenticated principal');
    const can = (permission: Permission) => hasPermission(principal.role, permission);
    const isDealer = principal.role === 'DEALER';
    if (terms.length === 0) return { terms };

    const found = await this.db.asCurrentUser(async (tx) => {
      // One query at a time: a transaction is a single connection.
      const vehicles = can(Permission.DealerPricingView) ? await this.findVehicles(tx, terms, limit, isDealer) : undefined;
      const purchases = can(Permission.OrdersRead) ? await this.findPurchases(tx, terms, limit, !isDealer) : undefined;
      const dealers = can(Permission.DealersRead) ? await this.findDealers(tx, terms, limit) : undefined;
      const snapshot = vehicles?.length ? await this.settings.getSnapshot(tx) : null;
      return { vehicles, purchases, dealers, snapshot };
    });

    const response: {
      terms: readonly string[];
      vehicles?: SearchVehicleHit[];
      purchases?: SearchPurchaseHit[];
      dealers?: SearchDealerHit[];
    } = { terms };
    if (found.vehicles) {
      response.vehicles = [];
      for (const row of found.vehicles) response.vehicles.push(await this.toVehicleHit(row, found.snapshot!.pricing));
    }
    if (found.purchases) {
      response.purchases = found.purchases.map((p) => ({
        id: p.id,
        purchaseNumber: p.purchaseNumber,
        status: p.status,
        purchasedAt: p.purchasedAt,
        totalBuyPriceNZD: (p.priceSnapshot as unknown as LandedPriceBreakdown).totalBuyPriceNZD,
        vehicle: p.vehicle,
        ...(!isDealer ? { dealer: { dealerCode: p.dealer.dealerCode, legalTradingName: p.dealer.legalName } } : {}),
      }));
    }
    if (found.dealers) {
      response.dealers = found.dealers.map((d) => ({
        id: d.id,
        dealerCode: d.dealerCode,
        legalTradingName: d.legalName,
        location: d.location,
        region: d.region,
        status: d.status,
      }));
    }
    return response;
  }

  private findVehicles(tx: Tx, terms: readonly string[], limit: number, liveOnly: boolean): Promise<VehicleRow[]> {
    const fields = liveOnly ? DEALER_VEHICLE_FIELDS : STAFF_VEHICLE_FIELDS;
    const where: Prisma.VehicleWhereInput = {
      ...(liveOnly ? { status: 'AVAILABLE', listingExpiresAt: { gt: new Date() } } : {}),
      AND: terms.map((term) => {
        const year = yearOf(term);
        const statuses = liveOnly ? [] : enumHits(VehicleStatus, term);
        return {
          OR: [
            ...fields.map((field) => ({ [field]: contains(term) })),
            ...(year !== null ? [{ year }] : []),
            ...(statuses.length > 0 ? [{ status: { in: statuses } }] : []),
          ],
        };
      }),
    };
    return tx.vehicle.findMany({ where, orderBy: { updatedAt: 'desc' }, take: limit, select: vehicleSelect });
  }

  private findPurchases(tx: Tx, terms: readonly string[], limit: number, withDealer: boolean) {
    const where: Prisma.PurchaseWhereInput = {
      AND: terms.map((term) => {
        const year = yearOf(term);
        return {
          OR: [
            { purchaseNumber: contains(term) },
            ...PURCHASE_VEHICLE_FIELDS.map((field) => ({ vehicle: { is: { [field]: contains(term) } } })),
            ...(year !== null ? [{ vehicle: { is: { year } } }] : []),
            ...(withDealer
              ? [{ dealer: { is: { legalName: contains(term) } } }, { dealer: { is: { dealerCode: contains(term) } } }]
              : []),
          ],
        };
      }),
    };
    return tx.purchase.findMany({
      where,
      orderBy: { purchasedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        purchaseNumber: true,
        status: true,
        purchasedAt: true,
        priceSnapshot: true,
        vehicle: { select: { year: true, make: true, model: true, grade: true, stockId: true, vinChassis: true } },
        dealer: { select: { dealerCode: true, legalName: true } },
      },
    });
  }

  private findDealers(tx: Tx, terms: readonly string[], limit: number) {
    const where: Prisma.DealerWhereInput = {
      AND: terms.map((term) => {
        const statuses = enumHits(DealerStatus, term);
        return {
          OR: [
            ...DEALER_FIELDS.map((field) => ({ [field]: contains(term) })),
            ...(statuses.length > 0 ? [{ status: { in: statuses } }] : []),
          ],
        };
      }),
    };
    return tx.dealer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, dealerCode: true, legalName: true, location: true, region: true, status: true },
    });
  }

  private async toVehicleHit(
    row: VehicleRow,
    pricing: Parameters<PricingService['calculateLandedPrice']>[2],
  ): Promise<SearchVehicleHit> {
    const image = row.images[0];
    let imageUrl: string | null = image?.externalUrl ?? null;
    const file = image?.storedFile;
    if (!imageUrl && file?.status === 'CLEAN') {
      imageUrl = (
        await this.storage.createReadUrl(file.container, file.blobName, {
          ttlSeconds: IMAGE_URL_TTL_SECONDS,
          downloadName: file.originalName,
        })
      ).url;
    }
    return {
      id: row.id,
      stockId: row.stockId,
      vinChassis: row.vinChassis,
      year: row.year,
      make: row.make,
      model: row.model,
      grade: row.grade,
      odometerKm: row.odometerKm,
      status: row.status,
      totalBuyPriceNZD: this.pricing.calculateLandedPrice(row.carCostJPY, row.japanLocation, pricing, row.updatedAt)
        .totalBuyPriceNZD,
      imageUrl,
    };
  }
}
