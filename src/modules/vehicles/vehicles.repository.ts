import { Injectable } from '@nestjs/common';
import { cursorPageArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { VehicleStatus } from '../../generated/prisma/enums.js';
import type { PricingConfig } from '../pricing/pricing.types.js';
import {
  buildVehicleWhere,
  defaultVehicleDir,
  shownStatusWhere,
  VEHICLE_OPTION_FIELDS,
  vehiclePageSql,
  type VehicleOptionField,
} from './vehicle-list.query.js';
import type {
  BatchVehicleItemInput,
  ListVehiclesQuery,
  UpdateVehicleInput,
  VehicleFilterQuery,
} from './vehicles.schemas.js';

export const vehicleInclude = {
  images: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      storedFile: {
        select: { id: true, status: true, container: true, blobName: true, originalName: true },
      },
    },
  },
  charges: {
    orderBy: { sortOrder: 'asc' as const },
  },
  documents: {
    orderBy: { uploadedAt: 'asc' as const },
    include: {
      storedFile: {
        select: { id: true, status: true, container: true, blobName: true, originalName: true },
      },
    },
  },
  purchase: {
    select: { id: true },
  },
} satisfies Prisma.VehicleInclude;

export type VehicleWithRelations = Prisma.VehicleGetPayload<{ include: typeof vehicleInclude }>;


/** Optional NPS sheet text columns, written as given (`null` clears on update). */
const NPS_TEXT_FIELDS = [
  'lotNo',
  'modelCode',
  'meter',
  'firstRegistration',
  'inspectionExpiry',
  'welfareVehicle',
  'vehicleHistory',
  'auctionCondition',
  'remarks',
  'memo',
] as const;

export interface CreateVehicleData {
  readonly input: BatchVehicleItemInput & { readonly stockId: string };
  readonly japanLocation: string | null;
  readonly publish: boolean;
  readonly publishedAt?: Date;
  readonly listingExpiresAt?: Date;
}

@Injectable()
export class VehiclesRepository {
  findById(tx: Tx, id: string): Promise<VehicleWithRelations | null> {
    return tx.vehicle.findUnique({ where: { id }, include: vehicleInclude });
  }

  /**
   * One page of vehicles. Without `page` and with the default sort: a cursor page in id order (as
   * before). Otherwise a numbered page with `total`, ordered by `sort` (price and latest activity
   * are computed in SQL), with the price limits applied.
   */
  async list(
    tx: Tx,
    query: ListVehiclesQuery,
    options: { readonly dealerView: boolean; readonly pricing: PricingConfig },
  ): Promise<{ rows: VehicleWithRelations[]; total?: number; page?: number }> {
    const now = new Date();
    const where = buildVehicleWhere(query, { dealerView: options.dealerView, now });
    const priceLimited = query.minPrice !== undefined || query.maxPrice !== undefined;

    if (query.page === undefined && query.sort === 'default' && !priceLimited) {
      const rows = await tx.vehicle.findMany({
        ...cursorPageArgs({ cursor: query.cursor, limit: query.limit }),
        include: vehicleInclude,
        where,
      });
      return { rows };
    }

    const page = query.page ?? 1;
    const matching = await tx.vehicle.findMany({ where, select: { id: true } });
    if (matching.length === 0) return { rows: [], total: 0, page };
    const sql = (offset: number, limit: number) =>
      vehiclePageSql({
        ids: matching.map((m) => m.id),
        sort: query.sort,
        dir: query.dir ?? defaultVehicleDir(query.sort),
        minPrice: query.minPrice,
        maxPrice: query.maxPrice,
        pricing: options.pricing,
        offset,
        limit,
      });
    const pageRows = await tx.$queryRaw<{ id: string; total: number }[]>(sql((page - 1) * query.limit, query.limit));
    let total = pageRows[0]?.total;
    if (total === undefined) {
      // Past the last page: count without paging.
      total = priceLimited ? ((await tx.$queryRaw<{ total: number }[]>(sql(0, 1)))[0]?.total ?? 0) : matching.length;
    }
    const ids = pageRows.map((r) => r.id);
    const found = ids.length > 0 ? await tx.vehicle.findMany({ where: { id: { in: ids } }, include: vehicleInclude }) : [];
    const byId = new Map(found.map((v) => [v.id, v]));
    return { rows: ids.flatMap((id) => byId.get(id) ?? []), total, page };
  }

  /** Counts for the status selector and the "Missing images" toggle, over the other filters. */
  async counts(
    tx: Tx,
    query: VehicleFilterQuery,
    options: { readonly dealerView: boolean },
  ): Promise<{ all: number; byStatus: Record<'DRAFT' | 'AVAILABLE' | 'SOLD' | 'WITHDRAWN', number>; missingImages: number }> {
    const now = new Date();
    const base = buildVehicleWhere(query, { dealerView: options.dealerView, now, except: 'status' });
    const count = (extra: Prisma.VehicleWhereInput) => tx.vehicle.count({ where: { AND: [base, extra] } });
    const all = await count({});
    const byStatus = {
      DRAFT: await count(shownStatusWhere('DRAFT', now)),
      AVAILABLE: await count(shownStatusWhere('AVAILABLE', now)),
      SOLD: await count(shownStatusWhere('SOLD', now)),
      WITHDRAWN: await count(shownStatusWhere('WITHDRAWN', now)),
    };
    const missingImages = await count({ images: { none: {} } });
    return { all, byStatus, missingImages };
  }

  /**
   * Faceted option counts for the advanced filters: each field's values with how many vehicles
   * have them, counting with every other filter applied and that field's own filter left out.
   */
  async facets(
    tx: Tx,
    query: VehicleFilterQuery,
    options: { readonly dealerView: boolean },
  ): Promise<Record<VehicleOptionField, { value: string; count: number }[]>> {
    const now = new Date();
    const result = {} as Record<VehicleOptionField, { value: string; count: number }[]>;
    for (const field of VEHICLE_OPTION_FIELDS) {
      const where = buildVehicleWhere(query, { dealerView: options.dealerView, now, except: field });
      const groups = await tx.vehicle.groupBy({ by: [field], where, _count: { _all: true } });
      result[field] = groups
        .flatMap((g) => {
          const value = (g as Record<string, unknown>)[field];
          return typeof value === 'string' && value.trim() ? [{ value: value.trim(), count: g._count._all }] : [];
        })
        .sort((a, b) => a.value.localeCompare(b.value));
    }
    return result;
  }

  findActiveConflicts(
    tx: Tx,
    candidates: readonly { readonly stockId: string; readonly vinChassis: string }[],
    excludeId?: string,
  ): Promise<{ stockId: string; vinChassis: string }[]> {
    if (candidates.length === 0) return Promise.resolve([]);
    return tx.vehicle.findMany({
      where: {
        status: { not: 'WITHDRAWN' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
        OR: candidates.flatMap((c) => [
          { stockId: { equals: c.stockId, mode: 'insensitive' } },
          { vinChassis: { equals: c.vinChassis, mode: 'insensitive' } },
        ]),
      },
      select: { stockId: true, vinChassis: true },
    });
  }

  /**
   * Vehicles (any status) holding any of these Stock IDs or chassis numbers, case-insensitively,
   * most recently updated first.
   */
  findByIdentity(
    tx: Tx,
    stockIds: readonly string[],
    vinChassis: readonly string[],
  ): Promise<{ id: string; stockId: string; vinChassis: string; status: VehicleStatus }[]> {
    const or: Prisma.VehicleWhereInput[] = [
      ...stockIds.map((stockId) => ({ stockId: { equals: stockId, mode: 'insensitive' as const } })),
      ...vinChassis.map((vin) => ({ vinChassis: { equals: vin, mode: 'insensitive' as const } })),
    ];
    if (or.length === 0) return Promise.resolve([]);
    return tx.vehicle.findMany({
      where: { OR: or },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, stockId: true, vinChassis: true, status: true },
    });
  }

  /**
   * Highest number used after `prefix` (e.g. "NIS-2026-") by any vehicle, or 0. Call it after taking
   * the stock-ID advisory lock so two batches cannot hand out the same ID.
   */
  async highestStockNumber(tx: Tx, prefix: string): Promise<number> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('vehicles.stock_id'))`;
    // `prefix` comes from stockIdPrefix(): letters, digits and hyphens only, so it is safe in a pattern.
    const pattern = `^${prefix.toUpperCase()}([0-9]{1,9})$`;
    const rows = await tx.$queryRaw<{ highest: number | null }[]>`
      SELECT max((substring(upper("stock_id") FROM ${pattern}))::int) AS "highest"
      FROM "vehicles"
      WHERE upper("stock_id") LIKE ${`${prefix.toUpperCase()}%`}`;
    return rows[0]?.highest ?? 0;
  }

  create(tx: Tx, { input, japanLocation, publish, publishedAt, listingExpiresAt }: CreateVehicleData): Promise<VehicleWithRelations> {
    return tx.vehicle.create({
      data: {
        stockId: input.stockId,
        vinChassis: input.vinChassis,
        make: input.make,
        model: input.model,
        grade: input.grade,
        year: input.year,
        odometerKm: input.odometerKm,
        odometerUnit: input.odometerUnit,
        transmission: input.transmission ?? null,
        color: input.color,
        fuelType: input.fuelType,
        driveType: input.driveType ?? null,
        engineCc: input.engineCc ?? null,
        fuelEconomy: input.fuelEconomy ?? null,
        bodyType: input.bodyType ?? null,
        auctionGrade: input.auctionGrade,
        interiorGrade: input.interiorGrade ?? null,
        exteriorGrade: input.exteriorGrade ?? null,
        doors: input.doors ?? null,
        ...Object.fromEntries(NPS_TEXT_FIELDS.map((field) => [field, input[field] ?? null])),
        overallCondition: input.overallCondition ?? null,
        conditionSummary: input.conditionSummary ?? null,
        inspectionDate: input.inspectionDate ? new Date(`${input.inspectionDate}T00:00:00.000Z`) : null,
        conditionReportUrl: input.conditionReportUrl ?? null,
        location: input.location ?? (japanLocation ? `${japanLocation} yard` : 'Japan'),
        japanLocation,
        knownDefects: [...input.knownDefects],
        carCostJPY: input.carCostJPY,
        stockReference: input.stockReference ?? null,
        status: publish ? 'AVAILABLE' : 'DRAFT',
        publishedAt: publish ? (publishedAt ?? new Date()) : null,
        listingExpiresAt: publish ? (listingExpiresAt ?? null) : null,
        images: {
          create: input.images.map((img, idx) => ({
            sortOrder: idx,
            storedFileId: img.storedFileId ?? null,
            externalUrl: img.url ?? null,
          })),
        },
        charges: {
          create: (input.vehicleCharges ?? []).map((charge, idx) => ({
            label: charge.label,
            amountNzd: charge.amountNZD.toFixed(2),
            sortOrder: idx,
          })),
        },
        documents: {
          create: input.supportingDocuments.map((doc) => ({
            name: doc.name,
            docType: doc.type,
            storedFileId: doc.storedFileId ?? null,
            externalUrl: doc.url ?? null,
            sizeLabel: doc.size ?? null,
          })),
        },
      },
      include: vehicleInclude,
    });
  }

  async update(
    tx: Tx,
    id: string,
    input: UpdateVehicleInput,
    japanLocation?: string | null,
  ): Promise<VehicleWithRelations> {
    if (input.images !== undefined) {
      await tx.vehicleImage.deleteMany({ where: { vehicleId: id } });
    }
    if (input.vehicleCharges !== undefined) {
      await tx.vehicleCharge.deleteMany({ where: { vehicleId: id } });
    }
    if (input.supportingDocuments !== undefined) {
      await tx.vehicleDocument.deleteMany({ where: { vehicleId: id } });
    }

    return tx.vehicle.update({
      where: { id },
      data: {
        ...(input.stockId !== undefined ? { stockId: input.stockId } : {}),
        ...(input.vinChassis !== undefined ? { vinChassis: input.vinChassis } : {}),
        ...(input.make !== undefined ? { make: input.make } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.grade !== undefined ? { grade: input.grade } : {}),
        ...(input.year !== undefined ? { year: input.year } : {}),
        ...(input.odometerKm !== undefined ? { odometerKm: input.odometerKm } : {}),
        ...(input.odometerUnit !== undefined ? { odometerUnit: input.odometerUnit } : {}),
        ...(input.transmission !== undefined ? { transmission: input.transmission } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.fuelType !== undefined ? { fuelType: input.fuelType } : {}),
        ...(input.driveType !== undefined ? { driveType: input.driveType } : {}),
        ...(input.engineCc !== undefined ? { engineCc: input.engineCc } : {}),
        ...(input.fuelEconomy !== undefined ? { fuelEconomy: input.fuelEconomy } : {}),
        ...(input.bodyType !== undefined ? { bodyType: input.bodyType } : {}),
        ...(input.auctionGrade !== undefined ? { auctionGrade: input.auctionGrade } : {}),
        ...(input.interiorGrade !== undefined ? { interiorGrade: input.interiorGrade } : {}),
        ...(input.exteriorGrade !== undefined ? { exteriorGrade: input.exteriorGrade } : {}),
        ...(input.doors !== undefined ? { doors: input.doors } : {}),
        ...Object.fromEntries(
          NPS_TEXT_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]),
        ),
        ...(input.overallCondition !== undefined ? { overallCondition: input.overallCondition } : {}),
        ...(input.conditionSummary !== undefined ? { conditionSummary: input.conditionSummary } : {}),
        ...(input.inspectionDate !== undefined
          ? { inspectionDate: input.inspectionDate ? new Date(`${input.inspectionDate}T00:00:00.000Z`) : null }
          : {}),
        ...(input.conditionReportUrl !== undefined ? { conditionReportUrl: input.conditionReportUrl } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(japanLocation !== undefined ? { japanLocation } : {}),
        ...(input.knownDefects !== undefined ? { knownDefects: [...input.knownDefects] } : {}),
        ...(input.carCostJPY !== undefined ? { carCostJPY: input.carCostJPY } : {}),
        ...(input.stockReference !== undefined ? { stockReference: input.stockReference } : {}),
        ...(input.images !== undefined
          ? {
              images: {
                create: input.images.map((img, idx) => ({
                  sortOrder: idx,
                  storedFileId: img.storedFileId ?? null,
                  externalUrl: img.url ?? null,
                })),
              },
            }
          : {}),
        ...(input.vehicleCharges !== undefined
          ? {
              charges: {
                create: input.vehicleCharges.map((charge, idx) => ({
                  label: charge.label,
                  amountNzd: charge.amountNZD.toFixed(2),
                  sortOrder: idx,
                })),
              },
            }
          : {}),
        ...(input.supportingDocuments !== undefined
          ? {
              documents: {
                create: input.supportingDocuments.map((doc) => ({
                  name: doc.name,
                  docType: doc.type,
                  storedFileId: doc.storedFileId ?? null,
                  externalUrl: doc.url ?? null,
                  sizeLabel: doc.size ?? null,
                })),
              },
            }
          : {}),
      },
      include: vehicleInclude,
    });
  }

  publish(tx: Tx, id: string, publishedAt: Date, listingExpiresAt: Date): Promise<VehicleWithRelations> {
    return tx.vehicle.update({
      where: { id },
      data: {
        status: 'AVAILABLE',
        publishedAt,
        listingExpiresAt,
        withdrawnAutomatic: null,
        withdrawalReason: null,
        withdrawnAt: null,
        withdrawnBy: null,
      },
      include: vehicleInclude,
    });
  }

  withdraw(tx: Tx, id: string, data: { automatic: boolean; reason: string; at: Date; by: string }): Promise<VehicleWithRelations> {
    return tx.vehicle.update({
      where: { id },
      data: {
        status: 'WITHDRAWN',
        listingExpiresAt: null,
        withdrawnAutomatic: data.automatic,
        withdrawalReason: data.reason,
        withdrawnAt: data.at,
        withdrawnBy: data.by,
      },
      include: vehicleInclude,
    });
  }
}
