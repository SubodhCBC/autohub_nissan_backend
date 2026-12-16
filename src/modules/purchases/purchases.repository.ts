import { Injectable } from '@nestjs/common';
import { cursorPageArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { FulfilmentMethod, PurchaseDocumentType, PurchaseStatus } from '../../generated/prisma/enums.js';
import type { ComponentCBreakdown, LandedPriceBreakdown } from '../pricing/pricing.types.js';
import { vehicleInclude } from '../vehicles/vehicles.repository.js';
import { PURCHASE_STATUS_STEPS } from './purchase-flow.js';
import { buildPurchaseWhere, defaultPurchaseDir, purchasePageSql, purchaseViewWhere } from './purchase-list.query.js';
import type { ListPurchasesQuery, PurchaseFilterQuery, UpdatePurchaseShippingInput } from './purchases.schemas.js';

export const purchaseInclude = {
  vehicle: { include: vehicleInclude },
  dealer: {
    select: {
      id: true,
      dealerCode: true,
      legalName: true,
      address: true,
      location: true,
      region: true,
      complianceCentreId: true,
      primaryContactName: true,
      primaryContactEmail: true,
      primaryContactPhone: true,
    },
  },
  statusHistory: {
    orderBy: { stepOrder: 'asc' as const },
  },
  documents: {
    orderBy: { uploadedAt: 'asc' as const },
    include: {
      storedFile: {
        select: { id: true, status: true, container: true, blobName: true, originalName: true },
      },
    },
  },
} satisfies Prisma.PurchaseInclude;

export type PurchaseWithRelations = Prisma.PurchaseGetPayload<{ include: typeof purchaseInclude }>;

export interface CreatePurchaseData {
  readonly purchaseNumber: string;
  readonly vehicleId: string;
  readonly dealerId: string;
  readonly purchasedByUserId: string;
  readonly purchasedByUserName: string;
  readonly purchasedAt: Date;
  readonly priceSnapshot: LandedPriceBreakdown;
  readonly componentC: ComponentCBreakdown;
  readonly fulfilment: FulfilmentMethod;
  readonly deliveryAddress: string;
  readonly termsVersion: string;
}

@Injectable()
export class PurchasesRepository {
  findById(tx: Tx, id: string): Promise<PurchaseWithRelations | null> {
    return tx.purchase.findUnique({ where: { id }, include: purchaseInclude });
  }

  /**
   * One page of purchases. Without `page`, with the default sort and no price limits: a cursor page
   * in id order. Otherwise a numbered page with `total`, ordered by `sort`.
   */
  async list(
    tx: Tx,
    query: ListPurchasesQuery,
    options: { readonly heiwaRules: boolean; readonly showDealer: boolean },
  ): Promise<{ rows: PurchaseWithRelations[]; total?: number; page?: number }> {
    const where = buildPurchaseWhere(query, { now: new Date(), ...options });
    const priceLimited = query.minPrice !== undefined || query.maxPrice !== undefined;

    if (query.page === undefined && query.sort === 'default' && !priceLimited) {
      const rows = await tx.purchase.findMany({
        ...cursorPageArgs({ cursor: query.cursor, limit: query.limit }),
        include: purchaseInclude,
        where,
      });
      return { rows };
    }

    const page = query.page ?? 1;
    const matching = await tx.purchase.findMany({ where, select: { id: true } });
    if (matching.length === 0) return { rows: [], total: 0, page };
    const sql = (offset: number, limit: number) =>
      purchasePageSql({
        ids: matching.map((m) => m.id),
        sort: query.sort,
        dir: query.dir ?? defaultPurchaseDir(query.sort),
        minPrice: query.minPrice,
        maxPrice: query.maxPrice,
        offset,
        limit,
      });
    const pageRows = await tx.$queryRaw<{ id: string; total: number }[]>(sql((page - 1) * query.limit, query.limit));
    let total = pageRows[0]?.total;
    if (total === undefined) {
      total = priceLimited ? ((await tx.$queryRaw<{ total: number }[]>(sql(0, 1)))[0]?.total ?? 0) : matching.length;
    }
    const ids = pageRows.map((r) => r.id);
    const found = ids.length > 0 ? await tx.purchase.findMany({ where: { id: { in: ids } }, include: purchaseInclude }) : [];
    const byId = new Map(found.map((p) => [p.id, p]));
    return { rows: ids.flatMap((id) => byId.get(id) ?? []), total, page };
  }

  /**
   * Counts for the status selector (other filters applied, status and view not) and the view tabs
   * (status and other filters applied, view not). Price limits are not applied to counts.
   */
  async counts(
    tx: Tx,
    query: PurchaseFilterQuery,
    options: { readonly heiwaRules: boolean; readonly showDealer: boolean },
  ) {
    const now = new Date();
    const byStatusBase = buildPurchaseWhere(query, { now, ...options, except: 'both' });
    const byStatus: Record<string, number> = {};
    for (const group of await tx.purchase.groupBy({ by: ['status'], where: byStatusBase, _count: { _all: true } })) {
      byStatus[group.status] = group._count._all;
    }
    const viewBase = buildPurchaseWhere(query, { now, ...options, except: 'view' });
    const count = (extra: Prisma.PurchaseWhereInput) => tx.purchase.count({ where: { AND: [viewBase, extra] } });
    const all = await count({});
    const byView = {
      ATTENTION: await count(purchaseViewWhere('ATTENTION', options.heiwaRules, now)),
      ON_TRACK: await count(purchaseViewWhere('ON_TRACK', options.heiwaRules, now)),
      DELIVERED: await count(purchaseViewWhere('DELIVERED', options.heiwaRules, now)),
    };
    return { all, byStatus, byView };
  }

  async nextPurchaseNumber(tx: Tx, now: Date): Promise<string> {
    const rows = await tx.$queryRaw<{ n: bigint | number | string }[]>`SELECT nextval('app.purchase_number_seq') AS n`;
    const seq = Number(rows[0]!.n);
    const nzYear = new Intl.DateTimeFormat('en-CA', { year: 'numeric', timeZone: 'Pacific/Auckland' }).format(now);
    return `PUR-NZ-${nzYear}-${String(seq).padStart(3, '0')}`;
  }

  async lockVehicleRow(tx: Tx, vehicleId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "vehicles" WHERE "id" = ${vehicleId}::uuid FOR UPDATE`;
    return rows.length > 0;
  }

  async markVehicleSold(tx: Tx, vehicleId: string, dealerId: string, soldAt: Date): Promise<boolean> {
    const updated = await tx.vehicle.updateMany({
      where: { id: vehicleId, status: 'AVAILABLE' },
      data: { status: 'SOLD', soldToDealerId: dealerId, soldAt },
    });
    return updated.count === 1;
  }

  createPurchase(tx: Tx, data: CreatePurchaseData): Promise<PurchaseWithRelations> {
    return tx.purchase.create({
      data: {
        purchaseNumber: data.purchaseNumber,
        vehicleId: data.vehicleId,
        dealerId: data.dealerId,
        purchasedByUserId: data.purchasedByUserId,
        purchasedAt: data.purchasedAt,
        priceSnapshot: data.priceSnapshot as unknown as Prisma.InputJsonValue,
        componentC: data.componentC as unknown as Prisma.InputJsonValue,
        fulfilment: data.fulfilment,
        deliveryAddress: data.deliveryAddress,
        termsVersion: data.termsVersion,
        status: 'PURCHASE_CONFIRMED',
        statusHistory: {
          create: PURCHASE_STATUS_STEPS.map((step) => ({
            stepOrder: step.order,
            status: step.status,
            label: step.label,
            completedAt: step.status === 'PURCHASE_CONFIRMED' ? data.purchasedAt : null,
            notes: step.status === 'PURCHASE_CONFIRMED' ? 'Purchase confirmed via Buy Now' : null,
            updatedBy: step.status === 'PURCHASE_CONFIRMED' ? data.purchasedByUserName : null,
            updatedByUserId: step.status === 'PURCHASE_CONFIRMED' ? data.purchasedByUserId : null,
          })),
        },
      },
      include: purchaseInclude,
    });
  }

  async advanceStatus(
    tx: Tx,
    params: {
      readonly purchaseId: string;
      readonly expectedStatus: PurchaseStatus;
      readonly nextStatus: PurchaseStatus;
      readonly notes?: string;
      readonly vesselName?: string;
      readonly voyageNumber?: string;
      readonly etaDate?: string;
      readonly actorUserId: string;
      readonly actorName: string;
      readonly completedAt: Date;
    },
  ): Promise<boolean> {
    const updated = await tx.purchase.updateMany({
      where: { id: params.purchaseId, status: params.expectedStatus },
      data: {
        status: params.nextStatus,
        ...(params.vesselName !== undefined ? { vesselName: params.vesselName } : {}),
        ...(params.voyageNumber !== undefined ? { voyageNumber: params.voyageNumber } : {}),
        ...(params.etaDate !== undefined ? { etaDate: new Date(`${params.etaDate}T00:00:00.000Z`) } : {}),
      },
    });
    if (updated.count === 0) return false;

    await tx.purchaseStatusStep.update({
      where: { purchaseId_status: { purchaseId: params.purchaseId, status: params.nextStatus } },
      data: {
        completedAt: params.completedAt,
        notes: params.notes ?? null,
        updatedBy: params.actorName,
        updatedByUserId: params.actorUserId,
      },
    });
    return true;
  }

  updateShipping(tx: Tx, id: string, input: UpdatePurchaseShippingInput): Promise<PurchaseWithRelations> {
    return tx.purchase.update({
      where: { id },
      data: {
        ...(input.vesselName !== undefined ? { vesselName: input.vesselName } : {}),
        ...(input.voyageNumber !== undefined ? { voyageNumber: input.voyageNumber } : {}),
        ...(input.etaDate !== undefined
          ? { etaDate: input.etaDate === null ? null : new Date(`${input.etaDate}T00:00:00.000Z`) }
          : {}),
      },
      include: purchaseInclude,
    });
  }

  async addDocument(
    tx: Tx,
    params: {
      readonly purchaseId: string;
      readonly storedFileId: string;
      readonly name: string;
      readonly docType: PurchaseDocumentType;
      readonly uploadedByUserId: string;
      readonly uploadedByName: string;
    },
  ): Promise<void> {
    await tx.purchaseDocument.create({
      data: {
        purchaseId: params.purchaseId,
        storedFileId: params.storedFileId,
        name: params.name,
        docType: params.docType,
        uploadedByUserId: params.uploadedByUserId,
        uploadedByName: params.uploadedByName,
      },
    });
  }

  async removeDocument(tx: Tx, purchaseId: string, documentId: string): Promise<number> {
    const res = await tx.purchaseDocument.deleteMany({
      where: { id: documentId, purchaseId },
    });
    return res.count;
  }

  async findUserNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return new Map();
    const rows = await tx.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, fullName: true },
    });
    return new Map(rows.map((r) => [r.id, r.fullName]));
  }
}
