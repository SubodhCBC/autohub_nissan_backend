import { Injectable } from '@nestjs/common';
import { cursorPageArgs, type CursorPageQuery } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { VehicleStatus } from '../../generated/prisma/enums.js';

export interface PhotoTargetRow {
  readonly id: string;
  readonly stockId: string;
  readonly vinChassis: string;
  readonly status: VehicleStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly publishedAt: Date | null;
  readonly soldAt: Date | null;
  readonly chassisKey: string;
  readonly imageCount: number;
}

export interface ExistingImageRow {
  readonly vehicleId: string;
  readonly sortOrder: number;
  readonly externalUrl: string | null;
  readonly sha256: string | null;
}

export interface NewVehicleImageRow {
  readonly vehicleId: string;
  readonly sortOrder: number;
  readonly storedFileId: string | null;
  readonly externalUrl: string | null;
}

const queueEntryInclude = {
  files: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      storedFile: {
        select: { id: true, status: true, container: true, blobName: true, originalName: true, sha256: true },
      },
    },
  },
  savedBy: { select: { fullName: true, email: true } },
} satisfies Prisma.VehiclePhotoQueueEntryInclude;

export type QueueEntryWithFiles = Prisma.VehiclePhotoQueueEntryGetPayload<{ include: typeof queueEntryInclude }>;

@Injectable()
export class VehiclePhotosRepository {
  /** Every vehicle (RLS-visible to the caller) whose compact vin_chassis is one of `keys`. */
  findPhotoTargets(tx: Tx, keys: readonly string[]): Promise<PhotoTargetRow[]> {
    if (keys.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<PhotoTargetRow[]>`
      SELECT v.id,
             v.stock_id          AS "stockId",
             v.vin_chassis       AS "vinChassis",
             v.status::text      AS "status",
             v.created_at        AS "createdAt",
             v.updated_at        AS "updatedAt",
             v.published_at      AS "publishedAt",
             v.sold_at           AS "soldAt",
             regexp_replace(upper(v.vin_chassis), '[^A-Z0-9]', '', 'g') AS "chassisKey",
             (SELECT count(*)::int FROM vehicle_images i WHERE i.vehicle_id = v.id) AS "imageCount"
        FROM vehicles v
       WHERE regexp_replace(upper(v.vin_chassis), '[^A-Z0-9]', '', 'g') = ANY(${[...keys]}::text[])`;
  }

  async existingImages(tx: Tx, vehicleId: string): Promise<ExistingImageRow[]> {
    const rows = await tx.vehicleImage.findMany({
      where: { vehicleId },
      select: { vehicleId: true, sortOrder: true, externalUrl: true, storedFile: { select: { sha256: true } } },
    });
    return rows.map((r) => ({
      vehicleId: r.vehicleId,
      sortOrder: r.sortOrder,
      externalUrl: r.externalUrl,
      sha256: r.storedFile?.sha256 ?? null,
    }));
  }

  async createImages(tx: Tx, rows: readonly NewVehicleImageRow[]): Promise<void> {
    if (rows.length === 0) return;
    await tx.vehicleImage.createMany({ data: [...rows] });
  }

  /** Marks the vehicle as changed, so listings sort and cache on the new photos. */
  async touchVehicle(tx: Tx, vehicleId: string): Promise<void> {
    await tx.vehicle.update({ where: { id: vehicleId }, data: { updatedAt: new Date() }, select: { id: true } });
  }

  findImageFiles(tx: Tx, ids: readonly string[]) {
    return tx.storedFile.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, status: true, contentType: true, sha256: true },
    });
  }

  // --- saved auto-match queue ------------------------------------------------

  findEntriesByKeys(tx: Tx, chassisKeys: readonly string[]): Promise<QueueEntryWithFiles[]> {
    if (chassisKeys.length === 0) return Promise.resolve([]);
    return tx.vehiclePhotoQueueEntry.findMany({
      where: { chassisKey: { in: [...chassisKeys] } },
      include: queueEntryInclude,
    });
  }

  findEntryByKey(tx: Tx, chassisKey: string): Promise<QueueEntryWithFiles | null> {
    return tx.vehiclePhotoQueueEntry.findUnique({ where: { chassisKey }, include: queueEntryInclude });
  }

  createEntry(
    tx: Tx,
    data: { chassisKey: string; displayKey: string; archiveName: string; savedByUserId: string },
  ): Promise<{ id: string }> {
    return tx.vehiclePhotoQueueEntry.create({ data, select: { id: true } });
  }

  async refreshEntry(
    tx: Tx,
    id: string,
    data: { displayKey: string; archiveName: string; savedByUserId: string },
  ): Promise<void> {
    await tx.vehiclePhotoQueueEntry.update({ where: { id }, data, select: { id: true } });
  }

  async addEntryFiles(
    tx: Tx,
    rows: readonly { entryId: string; storedFileId: string; sortOrder: number }[],
  ): Promise<void> {
    if (rows.length === 0) return;
    await tx.vehiclePhotoQueueFile.createMany({ data: [...rows] });
  }

  listEntries(tx: Tx, page: CursorPageQuery): Promise<QueueEntryWithFiles[]> {
    return tx.vehiclePhotoQueueEntry.findMany({ ...cursorPageArgs(page), include: queueEntryInclude });
  }

  /**
   * Deletes a queue entry and releases its files for the purge: files that by then belong to a
   * vehicle (auto-match) are kept, the rest (removed, duplicates, over the photo limit) are deleted.
   */
  async deleteEntry(tx: Tx, id: string): Promise<{ chassisKey: string; fileCount: number } | null> {
    const entry = await tx.vehiclePhotoQueueEntry.findUnique({
      where: { id },
      select: { chassisKey: true, files: { select: { storedFileId: true } } },
    });
    if (!entry) return null;
    await tx.vehiclePhotoQueueEntry.delete({ where: { id }, select: { id: true } });
    if (entry.files.length > 0) {
      // createMany: no RETURNING, so admins can record releases they cannot read back (RLS).
      await tx.storedFileRelease.createMany({
        data: entry.files.map((f) => ({ storedFileId: f.storedFileId })),
        skipDuplicates: true,
      });
    }
    return { chassisKey: entry.chassisKey, fileCount: entry.files.length };
  }
}
