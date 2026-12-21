import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Tx } from '../../../database/database.service.js';
import type { VehicleStatus } from '../../../generated/prisma/enums.js';
import { FIELD_BY_KEY, type ImportFieldKey } from './import-fields.js';

export interface ChassisMatch {
  readonly id: string;
  readonly vinChassis: string;
  readonly status: VehicleStatus;
  readonly imageCount: number;
}

/** csv_<yyyymmdd>_<hhmmss>_<4 hex> (UTC), as the table's check requires. */
export function csvBatchName(now: Date): string {
  const iso = now.toISOString();
  return `csv_${iso.slice(0, 10).replace(/-/g, '')}_${iso.slice(11, 19).replace(/:/g, '')}_${randomBytes(2).toString('hex')}`;
}

@Injectable()
export class CsvImportRepository {
  /** Extra headers added by SQL, normalised, by field. Unknown field names are ignored. */
  async extraSynonyms(tx: Tx): Promise<Map<string, ImportFieldKey>> {
    const rows = await tx.vehicleImportColumnSynonym.findMany({ select: { field: true, synonym: true } });
    return new Map(rows.flatMap((r) => (FIELD_BY_KEY.has(r.field as ImportFieldKey) ? [[r.synonym, r.field as ImportFieldKey]] : [])));
  }

  /**
   * Vehicles with these chassis numbers (any case), newest first, with their photo count. The same
   * rows the batch upsert decides with: the active one, else the latest withdrawn one.
   */
  async findByChassis(tx: Tx, chassis: readonly string[]): Promise<ChassisMatch[]> {
    if (chassis.length === 0) return [];
    const rows = await tx.vehicle.findMany({
      where: { vinChassis: { in: [...chassis], mode: 'insensitive' } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, vinChassis: true, status: true, _count: { select: { images: true } } },
    });
    return rows.map(({ _count, ...row }) => ({ ...row, imageCount: _count.images }));
  }

  /** Compact chassis keys that have photos waiting in the queue. */
  async queuedPhotoKeys(tx: Tx, keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await tx.vehiclePhotoQueueEntry.findMany({ where: { chassisKey: { in: [...keys] } }, select: { chassisKey: true } });
    return new Set(rows.map((r) => r.chassisKey));
  }

  /** Records a committed vehicle list as a finished import batch and links its vehicles to it. */
  async recordBatch(
    tx: Tx,
    input: {
      readonly fileName: string;
      readonly userId: string;
      readonly startedAt: Date;
      readonly created: number;
      readonly updated: number;
      readonly vehicleIds: readonly string[];
    },
  ): Promise<string> {
    const batch = await tx.vehicleImportBatch.create({
      data: {
        batchName: csvBatchName(input.startedAt),
        source: 'CSV_UPLOAD',
        fileName: input.fileName,
        status: 'COMPLETED',
        vehicleRows: input.created + input.updated,
        vehiclesCreated: input.created,
        vehiclesUpdated: input.updated,
        startedByUserId: input.userId,
        startedAt: input.startedAt,
        completedAt: new Date(),
      },
      select: { id: true },
    });
    await tx.vehicle.updateMany({ where: { id: { in: [...input.vehicleIds] } }, data: { importBatchId: batch.id, importFlag: null } });
    return batch.id;
  }
}
