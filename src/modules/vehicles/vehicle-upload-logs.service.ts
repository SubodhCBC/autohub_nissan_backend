import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { toNumberedPage, type Page } from '../../common/http/pagination.js';
import { DatabaseService } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import {
  VehicleUploadLogsRepository,
  type StoredImageFile,
  type UploadLogWithItems,
} from './vehicle-upload-logs.repository.js';
import type { ListPhotoUploadLogsQuery, RecordPhotoUploadLogInput } from './vehicles.schemas.js';

const IMAGE_URL_TTL_SECONDS = 300;

export type PhotoUploadResult = 'ATTACHED' | 'WAITING' | 'NO_NEW' | 'EMPTY';

export interface PhotoUploadLogImageResponse {
  readonly name: string;
  readonly storedFileId: string | null;
  /** Already stored for this chassis before this upload. */
  readonly existing: boolean;
  /** File scan status; null when the image was not uploaded or the file is gone. */
  readonly status: string | null;
  /** 5-minute signed URL (detail view only, once the file is scanned clean). */
  readonly url: string | null;
}

export interface PhotoUploadLogItemResponse {
  readonly fileName: string;
  readonly chassis: string;
  readonly result: PhotoUploadResult;
  readonly photos: number;
  readonly added: number;
  readonly ignored: number;
  readonly vehicleId: string | null;
  readonly stockId: string | null;
  /** e.g. "2021 Nissan Serena". */
  readonly vehicleLabel: string | null;
  readonly reason: string | null;
  readonly uploadedAt: Date | null;
  readonly images: readonly PhotoUploadLogImageResponse[];
}

export interface PhotoUploadLogResponse {
  readonly id: string;
  readonly startedAt: Date;
  readonly completedAt: Date;
  readonly uploadedBy: string;
  readonly uploadedByEmail: string;
  readonly summary: {
    readonly zips: number;
    /** Photos added to vehicles or kept for them (ATTACHED + WAITING). */
    readonly photosUploaded: number;
    readonly attached: number;
    readonly waiting: number;
    readonly noNew: number;
    readonly empty: number;
  };
  readonly items: readonly PhotoUploadLogItemResponse[];
}

interface StoredLogImage {
  readonly name: string;
  readonly storedFileId: string | null;
  readonly existing: boolean;
}

/**
 * History of bulk-image upload batches. The browser extracts each chassis .zip, uploads the photos
 * (POST /files/batch, POST /vehicles/photos) and, when the batch is finished, records the outcome
 * per .zip here. Referenced vehicles and files are checked; the counts are the browser's report.
 */
@Injectable()
export class VehicleUploadLogsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: VehicleUploadLogsRepository,
    private readonly storage: BlobStorageService,
    private readonly audit: AuditService,
  ) {}

  async record(input: RecordPhotoUploadLogInput): Promise<PhotoUploadLogResponse> {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('VehicleUploadLogsService requires an authenticated principal');

    const { log, files } = await this.db.asCurrentUser(async (tx) => {
      const vehicleIds = [...new Set(input.items.flatMap((item) => (item.vehicleId ? [item.vehicleId] : [])))];
      const known = await this.repo.existingVehicleIds(tx, vehicleIds);
      const missingVehicle = vehicleIds.find((id) => !known.has(id));
      if (missingVehicle) throw new BadRequestException(`Vehicle ${missingVehicle} does not exist`);

      const fileIds = uniqueFileIds(input.items.flatMap((item) => item.images));
      const stored = await this.repo.findStoredFiles(tx, fileIds);
      const storedIds = new Set(stored.map((f) => f.id));
      const missingFile = fileIds.find((id) => !storedIds.has(id));
      if (missingFile) throw new BadRequestException(`Referenced file ${missingFile} does not exist`);

      const id = await this.repo.create(tx, principal.userId, input);
      const count = (result: PhotoUploadResult) => input.items.filter((i) => i.result === result).length;
      await this.audit.record(tx, {
        action: AuditAction.VehiclePhotoUploadBatchCompleted,
        outcome: 'SUCCESS',
        target: { type: 'vehicle_photo_upload_log', id },
        metadata: {
          zips: input.items.length,
          photosUploaded: input.items.reduce(
            (sum, i) => sum + (i.result === 'ATTACHED' || i.result === 'WAITING' ? i.added : 0),
            0,
          ),
          attached: count('ATTACHED'),
          waiting: count('WAITING'),
          empty: count('EMPTY'),
        },
      });
      const saved = await this.repo.findById(tx, id);
      return { log: saved!, files: stored };
    });
    return this.toResponse(log, files, { signUrls: true });
  }

  /** Newest first. Images carry ids and scan status; open one log for signed URLs. */
  async list(query: ListPhotoUploadLogsQuery): Promise<Page<PhotoUploadLogResponse>> {
    const { found, files } = await this.db.asCurrentUser(async (tx) => {
      const result = await this.repo.list(tx, query);
      const shown = result.rows.slice(0, query.limit);
      const stored = await this.repo.findStoredFiles(tx, uniqueFileIds(shown.flatMap(logImages)));
      return { found: result, files: stored };
    });
    const map = async (rows: UploadLogWithItems[]) => {
      const items: PhotoUploadLogResponse[] = [];
      for (const row of rows) items.push(await this.toResponse(row, files, { signUrls: false }));
      return items;
    };
    if (found.total !== undefined) return toNumberedPage(await map(found.rows), found.total, query.page!);
    const hasMore = found.rows.length > query.limit;
    const page = hasMore ? found.rows.slice(0, query.limit) : found.rows;
    return { items: await map(page), nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null };
  }

  async findOne(id: string): Promise<PhotoUploadLogResponse> {
    const { log, files } = await this.db.asCurrentUser(async (tx) => {
      const found = await this.repo.findById(tx, id);
      if (!found) throw new NotFoundException('Upload log not found');
      return { log: found, files: await this.repo.findStoredFiles(tx, uniqueFileIds(logImages(found))) };
    });
    return this.toResponse(log, files, { signUrls: true });
  }

  private async toResponse(
    log: UploadLogWithItems,
    files: readonly StoredImageFile[],
    options: { readonly signUrls: boolean },
  ): Promise<PhotoUploadLogResponse> {
    const fileById = new Map(files.map((f) => [f.id, f]));
    const items: PhotoUploadLogItemResponse[] = [];
    for (const item of log.items) {
      const images: PhotoUploadLogImageResponse[] = [];
      for (const img of parseImages(item.images)) {
        const file = img.storedFileId ? fileById.get(img.storedFileId) : undefined;
        const url =
          options.signUrls && file?.status === 'CLEAN'
            ? (
                await this.storage.createReadUrl(file.container, file.blobName, {
                  ttlSeconds: IMAGE_URL_TTL_SECONDS,
                  downloadName: file.originalName,
                })
              ).url
            : null;
        images.push({ ...img, status: file?.status ?? null, url });
      }
      const v = item.vehicle;
      items.push({
        fileName: item.fileName,
        chassis: item.chassis,
        result: item.result as PhotoUploadResult,
        photos: item.photos,
        added: item.added,
        ignored: item.ignored,
        vehicleId: item.vehicleId,
        stockId: v?.stockId ?? null,
        vehicleLabel: v ? `${v.year} ${v.make} ${v.model}` : null,
        reason: item.reason,
        uploadedAt: item.uploadedAt,
        images,
      });
    }
    const count = (result: PhotoUploadResult) => items.filter((i) => i.result === result).length;
    return {
      id: log.id,
      startedAt: log.startedAt,
      completedAt: log.completedAt,
      uploadedBy: log.uploadedBy.fullName,
      uploadedByEmail: log.uploadedBy.email,
      summary: {
        zips: items.length,
        photosUploaded: items.reduce((sum, i) => sum + (i.result === 'ATTACHED' || i.result === 'WAITING' ? i.added : 0), 0),
        attached: count('ATTACHED'),
        waiting: count('WAITING'),
        noNew: count('NO_NEW'),
        empty: count('EMPTY'),
      },
      items,
    };
  }
}

function uniqueFileIds(images: readonly { readonly storedFileId?: string | null }[]): string[] {
  return [...new Set(images.flatMap((img) => (img.storedFileId ? [img.storedFileId] : [])))];
}

function logImages(log: UploadLogWithItems): StoredLogImage[] {
  return log.items.flatMap((item) => parseImages(item.images));
}

/** The JSON column is written only by this service; read it defensively all the same. */
function parseImages(value: unknown): StoredLogImage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): StoredLogImage[] => {
    if (!raw || typeof raw !== 'object') return [];
    const { name, storedFileId, existing } = raw as Record<string, unknown>;
    if (typeof name !== 'string') return [];
    return [
      {
        name,
        storedFileId: typeof storedFileId === 'string' ? storedFileId : null,
        existing: existing === true,
      },
    ];
  });
}
