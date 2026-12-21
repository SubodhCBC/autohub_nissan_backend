import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import type {
  VehicleImportBatchStatus,
  VehicleImportIssueOutcome,
  VehicleImportIssueScope,
  VehicleStatus,
} from '../../generated/prisma/enums.js';
import { pickPhotoTarget } from '../vehicles/chassis-key.js';
import type { UploadedPhotoFile } from './nfs-photo-check.js';
import type { NfsVehicleRow } from './nfs-vehicle-csv.js';

/** A batch left PROCESSING this long is taken to have died with its worker and may be run again. */
export const STALE_BATCH_AFTER_MS = 6 * 60 * 60 * 1000;

export type BatchClaim =
  | { readonly claimed: true; readonly batchId: string }
  | { readonly claimed: false; readonly batchId: string | null; readonly reason: 'ALREADY_PROCESSED' | 'IN_PROGRESS' };

export interface ImportTarget {
  readonly id: string;
  readonly stockId: string;
  readonly status: VehicleStatus;
}

export interface NewImportIssue {
  readonly scope: VehicleImportIssueScope;
  readonly outcome: VehicleImportIssueOutcome;
  readonly line?: number | null;
  readonly chassisNumber?: string | null;
  readonly fileName?: string | null;
  readonly columnName?: string | null;
  readonly message: string;
  readonly vehicleId?: string | null;
}

export interface BatchCounts {
  readonly vehicleRows: number;
  readonly vehiclesCreated: number;
  readonly vehiclesUpdated: number;
  readonly vehiclesRejected: number;
  readonly vehiclesFlagged: number;
  readonly photosReceived: number;
  readonly photosLoaded: number;
  readonly photosRejected: number;
}

/** What the import writes to a vehicle; everything else (status, Stock ID, charges, memo …) is left alone on update. */
export interface ImportedVehicleData {
  readonly row: NfsVehicleRow;
  /** The Japan location as configured in Settings (its spelling there). */
  readonly japanLocation: string;
  readonly batchId: string;
  readonly importFlag: string | null;
  /** Stored file ids of the new photos, in display order. */
  readonly storedFileIds: readonly string[];
}

@Injectable()
export class VehicleImportRepository {
  /**
   * Starts processing a batch folder: creates its row, or takes over one that FAILED or was left
   * PROCESSING for longer than {@link STALE_BATCH_AFTER_MS}. A batch already COMPLETED or REJECTED,
   * or being processed right now, is not claimed (send corrections as a new batch).
   */
  async claimBatch(tx: Tx, batchName: string, startedByUserId: string | null, now: Date): Promise<BatchClaim> {
    const existing = await tx.vehicleImportBatch.findUnique({
      where: { batchName },
      select: { id: true, status: true, startedAt: true },
    });
    if (!existing) {
      try {
        const created = await tx.vehicleImportBatch.create({
          data: { batchName, startedByUserId, startedAt: now },
          select: { id: true },
        });
        return { claimed: true, batchId: created.id };
      } catch (error) {
        // Another worker created it a moment ago.
        if (isUniqueViolation(error)) return { claimed: false, batchId: null, reason: 'IN_PROGRESS' };
        throw error;
      }
    }

    const stale = existing.status === 'PROCESSING' && now.getTime() - existing.startedAt.getTime() > STALE_BATCH_AFTER_MS;
    if (existing.status !== 'FAILED' && !stale) {
      return {
        claimed: false,
        batchId: existing.id,
        reason: existing.status === 'PROCESSING' ? 'IN_PROGRESS' : 'ALREADY_PROCESSED',
      };
    }
    // Conditional on the state just read, so two workers cannot both take it over.
    const taken = await tx.vehicleImportBatch.updateMany({
      where: { id: existing.id, status: existing.status, startedAt: existing.startedAt },
      data: { ...ZERO_COUNTS, status: 'PROCESSING', startedByUserId, startedAt: now, completedAt: null, reportFileName: null },
    });
    return taken.count === 1
      ? { claimed: true, batchId: existing.id }
      : { claimed: false, batchId: existing.id, reason: 'IN_PROGRESS' };
  }

  async finishBatch(
    tx: Tx,
    batchId: string,
    status: Exclude<VehicleImportBatchStatus, 'PROCESSING'>,
    counts: BatchCounts,
    completedAt: Date,
  ): Promise<void> {
    await tx.vehicleImportBatch.update({
      where: { id: batchId },
      data: { ...counts, status, completedAt },
      select: { id: true },
    });
  }

  /** What the import needs to know about each uploaded photo, by stored file id. */
  async findUploadedPhotos(tx: Tx, ids: readonly string[]): Promise<Map<string, UploadedPhotoFile>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.storedFile.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        ownerUserId: true,
        status: true,
        contentType: true,
        sizeBytes: true,
        imageWidth: true,
        imageHeight: true,
      },
    });
    return new Map(rows.map(({ id, ...file }) => [id, file]));
  }

  /**
   * Hands uploads the batch did not use to the maintenance purge (deleted after 24 hours unless
   * something references them by then). Only `ownerUserId`'s own uploads, and only ones no vehicle
   * or queue entry uses already.
   */
  async releaseUnusedUploads(tx: Tx, ids: readonly string[], ownerUserId: string): Promise<void> {
    if (ids.length === 0) return;
    const owned = await tx.storedFile.findMany({
      where: {
        id: { in: [...ids] },
        ownerUserId,
        vehicleImages: { none: {} },
        photoQueueFiles: { none: {} },
        vehicleDocuments: { none: {} },
        purchaseDocuments: { none: {} },
      },
      select: { id: true },
    });
    if (owned.length === 0) return;
    await tx.storedFileRelease.createMany({ data: owned.map((f) => ({ storedFileId: f.id })), skipDuplicates: true });
  }

  /** One numbered page of batches, newest first. */
  async listBatches(tx: Tx, page: { readonly skip: number; readonly take: number }) {
    const [rows, total] = [
      await tx.vehicleImportBatch.findMany({ orderBy: { startedAt: 'desc' }, ...page, select: BATCH_SELECT }),
      await tx.vehicleImportBatch.count(),
    ];
    return { rows, total };
  }

  async findBatch(tx: Tx, id: string) {
    return tx.vehicleImportBatch.findUnique({ where: { id }, select: BATCH_SELECT });
  }

  async listIssues(tx: Tx, batchId: string) {
    return tx.vehicleImportIssue.findMany({
      where: { batchId },
      orderBy: { sortOrder: 'asc' },
      select: {
        scope: true,
        outcome: true,
        line: true,
        chassisNumber: true,
        fileName: true,
        columnName: true,
        message: true,
        vehicleId: true,
      },
    });
  }

  /** Appends issues after any a previous (failed) run of the batch left. */
  async addIssues(tx: Tx, batchId: string, issues: readonly NewImportIssue[]): Promise<void> {
    if (issues.length === 0) return;
    const last = await tx.vehicleImportIssue.aggregate({ where: { batchId }, _max: { sortOrder: true } });
    const start = (last._max.sortOrder ?? -1) + 1;
    await tx.vehicleImportIssue.createMany({
      data: issues.map((issue, i) => ({
        batchId,
        sortOrder: start + i,
        scope: issue.scope,
        outcome: issue.outcome,
        line: issue.line ?? null,
        chassisNumber: clip(issue.chassisNumber, 64),
        fileName: clip(issue.fileName, 255),
        columnName: clip(issue.columnName, 64),
        message: clip(issue.message, 500)!,
        vehicleId: issue.vehicleId ?? null,
      })),
    });
  }

  /**
   * The vehicle each chassis number would update: the non-withdrawn vehicle whose chassis matches
   * (ignoring case, spaces and hyphens, as photo matching does), preferring a live listing, then a
   * draft, then a sold one. Withdrawn vehicles are never reused: the import creates a new one.
   */
  async findTargets(tx: Tx, chassisKeys: readonly string[]): Promise<Map<string, ImportTarget>> {
    if (chassisKeys.length === 0) return new Map();
    const rows = await tx.$queryRaw<
      {
        id: string;
        stockId: string;
        status: VehicleStatus;
        chassisKey: string;
        createdAt: Date;
        updatedAt: Date;
        publishedAt: Date | null;
        soldAt: Date | null;
      }[]
    >`
      SELECT v.id,
             v.stock_id     AS "stockId",
             v.status::text AS "status",
             regexp_replace(upper(v.vin_chassis), '[^A-Z0-9]', '', 'g') AS "chassisKey",
             v.created_at   AS "createdAt",
             v.updated_at   AS "updatedAt",
             v.published_at AS "publishedAt",
             v.sold_at      AS "soldAt"
        FROM vehicles v
       WHERE v.status <> 'WITHDRAWN'
         AND regexp_replace(upper(v.vin_chassis), '[^A-Z0-9]', '', 'g') = ANY(${[...chassisKeys]}::text[])`;

    const grouped = new Map<string, typeof rows>();
    for (const row of rows) grouped.set(row.chassisKey, [...(grouped.get(row.chassisKey) ?? []), row]);
    const targets = new Map<string, ImportTarget>();
    for (const [key, candidates] of grouped) {
      const picked = pickPhotoTarget(candidates);
      if (picked) targets.set(key, { id: picked.id, stockId: picked.stockId, status: picked.status });
    }
    return targets;
  }

  async createVehicle(tx: Tx, stockId: string, data: ImportedVehicleData): Promise<{ id: string }> {
    return tx.vehicle.create({
      data: {
        ...vehicleFields(data),
        stockId,
        status: 'DRAFT',
        images: { create: data.storedFileIds.map((storedFileId, sortOrder) => ({ sortOrder, storedFileId })) },
      },
      select: { id: true },
    });
  }

  /**
   * Replaces an unsold vehicle's data and photos. Returns false (and changes nothing) when the
   * vehicle was sold or withdrawn since it was looked up. Its previous uploaded photos are released:
   * the maintenance job deletes them a day later unless something else uses them by then.
   */
  async updateVehicle(tx: Tx, vehicleId: string, data: ImportedVehicleData): Promise<boolean> {
    const updated = await tx.vehicle.updateMany({
      where: { id: vehicleId, status: { in: ['DRAFT', 'AVAILABLE'] } },
      data: vehicleFields(data),
    });
    if (updated.count === 0) return false;

    const previous = await tx.vehicleImage.findMany({ where: { vehicleId }, select: { storedFileId: true } });
    await tx.vehicleImage.deleteMany({ where: { vehicleId } });
    await tx.vehicleImage.createMany({
      data: data.storedFileIds.map((storedFileId, sortOrder) => ({ vehicleId, sortOrder, storedFileId })),
    });
    const released = previous.flatMap((img) => (img.storedFileId ? [img.storedFileId] : []));
    if (released.length > 0) {
      await tx.storedFileRelease.createMany({
        data: released.map((storedFileId) => ({ storedFileId })),
        skipDuplicates: true,
      });
    }
    return true;
  }
}

const BATCH_SELECT = {
  id: true,
  batchName: true,
  source: true,
  fileName: true,
  status: true,
  vehicleRows: true,
  vehiclesCreated: true,
  vehiclesUpdated: true,
  vehiclesRejected: true,
  vehiclesFlagged: true,
  photosReceived: true,
  photosLoaded: true,
  photosRejected: true,
  startedAt: true,
  completedAt: true,
  startedBy: { select: { fullName: true } },
} as const;

const ZERO_COUNTS: BatchCounts = {
  vehicleRows: 0,
  vehiclesCreated: 0,
  vehiclesUpdated: 0,
  vehiclesRejected: 0,
  vehiclesFlagged: 0,
  photosReceived: 0,
  photosLoaded: 0,
  photosRejected: 0,
};

function vehicleFields({ row, japanLocation, batchId, importFlag }: ImportedVehicleData) {
  return {
    vinChassis: row.chassisNumber,
    make: row.make,
    model: row.model,
    grade: row.grade,
    year: row.modelYear,
    bodyType: row.bodyType,
    doors: row.doors,
    carCostJPY: row.vehicleCostJpy,
    japanLocation,
    yardLocation: row.yardLocation,
    location: row.yardLocation ?? `${japanLocation} yard`,
    odometerKm: row.odometerKm,
    odometerUnit: 'km',
    color: row.colour,
    transmission: row.transmission,
    fuelType: row.fuelType,
    driveType: row.driveType,
    engineCc: row.engineCc,
    auctionGrade: row.auctionGrade,
    interiorGrade: row.interiorGrade,
    exteriorGrade: row.exteriorGrade,
    inspectionDate: row.inspectionDate ? new Date(`${row.inspectionDate}T00:00:00.000Z`) : null,
    conditionSummary: row.conditionSummary,
    knownDefects: [...row.knownDefects],
    nfsReference: row.nfsReference,
    importBatchId: batchId,
    importFlag,
  };
}

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
