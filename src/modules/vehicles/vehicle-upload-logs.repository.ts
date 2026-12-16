import { Injectable } from '@nestjs/common';
import { cursorPageArgs, offsetArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ListPhotoUploadLogsQuery, RecordPhotoUploadLogInput } from './vehicles.schemas.js';

const uploadLogInclude = {
  uploadedBy: { select: { fullName: true, email: true } },
  items: {
    orderBy: { sortOrder: 'asc' as const },
    include: { vehicle: { select: { stockId: true, year: true, make: true, model: true } } },
  },
} satisfies Prisma.VehiclePhotoUploadLogInclude;

export type UploadLogWithItems = Prisma.VehiclePhotoUploadLogGetPayload<{ include: typeof uploadLogInclude }>;

export interface StoredImageFile {
  readonly id: string;
  readonly status: string;
  readonly container: string;
  readonly blobName: string;
  readonly originalName: string;
}

/** Batches with at least one .zip matching the search (file name or chassis) and result. */
function uploadLogWhere({ search, result }: ListPhotoUploadLogsQuery): Prisma.VehiclePhotoUploadLogWhereInput {
  const itemFilters: Prisma.VehiclePhotoUploadLogItemWhereInput[] = [
    ...(search
      ? [
          {
            OR: [
              { fileName: { contains: search, mode: 'insensitive' as const } },
              { chassis: { contains: search, mode: 'insensitive' as const } },
            ],
          },
        ]
      : []),
    ...(result ? [{ result }] : []),
  ];
  return itemFilters.length > 0 ? { items: { some: { AND: itemFilters } } } : {};
}

/** Bulk-image upload logs. Admin-only and append-only (RLS + grants). */
@Injectable()
export class VehicleUploadLogsRepository {
  async create(tx: Tx, uploadedByUserId: string, input: RecordPhotoUploadLogInput): Promise<string> {
    const { id } = await tx.vehiclePhotoUploadLog.create({
      data: {
        startedAt: new Date(input.startedAt),
        completedAt: new Date(input.completedAt),
        uploadedByUserId,
        items: {
          create: input.items.map((item, sortOrder) => ({
            sortOrder,
            fileName: item.fileName,
            chassis: item.chassis,
            result: item.result,
            photos: item.photos,
            added: item.added,
            ignored: item.ignored,
            vehicleId: item.vehicleId ?? null,
            reason: item.reason ?? null,
            uploadedAt: item.uploadedAt ? new Date(item.uploadedAt) : null,
            images: item.images.map((img) => ({
              name: img.name,
              storedFileId: img.storedFileId ?? null,
              existing: img.existing ?? false,
            })),
          })),
        },
      },
      select: { id: true },
    });
    return id;
  }

  findById(tx: Tx, id: string): Promise<UploadLogWithItems | null> {
    return tx.vehiclePhotoUploadLog.findUnique({ where: { id }, include: uploadLogInclude });
  }

  async list(tx: Tx, query: ListPhotoUploadLogsQuery): Promise<{ rows: UploadLogWithItems[]; total?: number }> {
    const where = uploadLogWhere(query);
    if (query.page !== undefined) {
      const rows = await tx.vehiclePhotoUploadLog.findMany({
        ...offsetArgs({ page: query.page, limit: query.limit }),
        orderBy: { id: 'desc' },
        where,
        include: uploadLogInclude,
      });
      return { rows, total: await tx.vehiclePhotoUploadLog.count({ where }) };
    }
    return {
      rows: await tx.vehiclePhotoUploadLog.findMany({
        ...cursorPageArgs({ cursor: query.cursor, limit: query.limit }),
        where,
        include: uploadLogInclude,
      }),
    };
  }

  /** Ids among `ids` that are vehicles visible to the caller. */
  async existingVehicleIds(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await tx.vehicle.findMany({ where: { id: { in: [...ids] } }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  }

  findStoredFiles(tx: Tx, ids: readonly string[]): Promise<StoredImageFile[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return tx.storedFile.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, status: true, container: true, blobName: true, originalName: true },
    });
  }
}
