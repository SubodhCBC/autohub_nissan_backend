import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import type { CursorPage, CursorPageQuery } from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import { compactChassisKey, MAX_VEHICLE_IMAGES, pickPhotoTarget } from './chassis-key.js';
import { VehiclePhotosRepository, type PhotoTargetRow, type QueueEntryWithFiles } from './vehicle-photos.repository.js';
import type {
  AttachedPhotosItem,
  AutoMatchResult,
  PhotoMatchResponse,
  QueuedPhotosItem,
  QueueEntryResponse,
  SubmitPhotosResponse,
} from './vehicle-photos.response.js';
import type { MatchVehiclePhotosInput, SubmitVehiclePhotosInput } from './vehicles.schemas.js';

const PHOTO_URL_TTL_SECONDS = 300;
const AUDIT_LIST_LIMIT = 50;

/** A photo to add: an uploaded file (compared by content hash) or an external image link (compared by URL). */
export type ImageCandidate = { readonly storedFileId: string; readonly sha256: string } | { readonly url: string };

interface ExistingImage {
  readonly sortOrder: number;
  readonly sha256: string | null;
  readonly externalUrl: string | null;
}

export interface ImageAppendPlan {
  readonly accepted: readonly (ImageCandidate & { readonly sortOrder: number })[];
  readonly duplicates: number;
  readonly overLimit: number;
}

/**
 * Decides which candidate photos to append after `existing`: skips photos already present
 * (same file content or same URL, including repeats within `candidates`), keeps the input
 * order, and stops at `limit` photos in total.
 */
export function planImageAppend(
  existing: readonly ExistingImage[],
  candidates: readonly ImageCandidate[],
  limit = MAX_VEHICLE_IMAGES,
): ImageAppendPlan {
  const seenHashes = new Set(existing.flatMap((img) => (img.sha256 ? [img.sha256] : [])));
  const seenUrls = new Set(existing.flatMap((img) => (img.externalUrl ? [img.externalUrl] : [])));
  let nextOrder = existing.reduce((max, img) => Math.max(max, img.sortOrder + 1), 0);
  let room = Math.max(0, limit - existing.length);
  const accepted: (ImageCandidate & { sortOrder: number })[] = [];
  let duplicates = 0;
  let overLimit = 0;

  for (const candidate of candidates) {
    const seen = 'url' in candidate ? seenUrls.has(candidate.url) : seenHashes.has(candidate.sha256);
    if (seen) {
      duplicates += 1;
      continue;
    }
    if (room === 0) {
      overLimit += 1;
      continue;
    }
    if ('url' in candidate) seenUrls.add(candidate.url);
    else seenHashes.add(candidate.sha256);
    accepted.push({ ...candidate, sortOrder: nextOrder });
    nextOrder += 1;
    room -= 1;
  }
  return { accepted, duplicates, overLimit };
}

/**
 * Bulk photos for the admin "Bulk Upload Images" page and the saved auto-match queue.
 * The browser opens the .zip archives and uploads the photos (POST /files/batch, or straight to
 * storage through POST /files/upload-urls and /files/complete); this service only receives stored
 * file ids grouped by chassis / VIN.
 */
@Injectable()
export class VehiclePhotosService {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: VehiclePhotosRepository,
    private readonly storage: BlobStorageService,
    private readonly audit: AuditService,
  ) {}

  /** Read-only preview: which vehicle (or queue entry) each chassis key would go to. */
  async match(input: MatchVehiclePhotosInput): Promise<PhotoMatchResponse> {
    const keyed = input.keys.map((key) => ({ key, chassisKey: compactChassisKey(key) }));
    const chassisKeys = [...new Set(keyed.map((k) => k.chassisKey))];

    return this.db.asCurrentUser(async (tx) => {
      const targets = targetsByKey(await this.repo.findPhotoTargets(tx, chassisKeys));
      const entries = new Map((await this.repo.findEntriesByKeys(tx, chassisKeys)).map((e) => [e.chassisKey, e]));
      return {
        items: keyed.map(({ key, chassisKey }) => {
          const vehicle = targets.get(chassisKey);
          const entry = entries.get(chassisKey);
          return {
            key,
            chassisKey,
            vehicle: vehicle
              ? {
                  id: vehicle.id,
                  stockId: vehicle.stockId,
                  vinChassis: vehicle.vinChassis,
                  status: vehicle.status,
                  imageCount: vehicle.imageCount,
                }
              : null,
            queued: entry ? { entryId: entry.id, photoCount: entry.files.length } : null,
          };
        }),
      };
    });
  }

  /** Attaches each group to its vehicle; groups with no vehicle go to the auto-match queue. */
  async submit(input: SubmitVehiclePhotosInput): Promise<SubmitPhotosResponse> {
    const principal = this.requirePrincipal();
    const groups = input.groups.map((g) => ({ ...g, chassisKey: compactChassisKey(g.key) }));
    const allIds = groups.flatMap((g) => g.storedFileIds);
    if (new Set(allIds).size !== allIds.length) {
      throw new BadRequestException('Each uploaded photo may appear only once across all groups');
    }

    return this.db.asCurrentUser(async (tx) => {
      const hashes = await this.loadImageHashes(tx, allIds);
      const targets = targetsByKey(await this.repo.findPhotoTargets(tx, groups.map((g) => g.chassisKey)));
      const attached: AttachedPhotosItem[] = [];
      const queued: QueuedPhotosItem[] = [];
      const skippedKeys: string[] = [];

      for (const group of groups) {
        const candidates = group.storedFileIds.map((id) => ({ storedFileId: id, sha256: hashes.get(id)! }));
        const target = targets.get(group.chassisKey);
        if (target) {
          const result = await this.appendImages(tx, target.id, candidates);
          attached.push({ key: group.key, vehicleId: target.id, stockId: target.stockId, ...result });
        } else if (input.queueUnmatched) {
          queued.push(await this.queuePhotos(tx, group, candidates, principal.userId));
        } else {
          skippedKeys.push(group.key);
        }
      }

      const attachedPhotosCount = sum(attached.map((a) => a.added));
      const queuedPhotosCount = sum(queued.map((q) => q.added));
      if (attached.length > 0) {
        await this.audit.record(tx, {
          action: AuditAction.VehiclePhotosAttached,
          outcome: 'SUCCESS',
          target: { type: 'vehicle_batch', id: `${attached.length}` },
          metadata: {
            photos: attachedPhotosCount,
            vehicles: attached.filter((a) => a.added > 0).length,
            stockIds: attached.map((a) => a.stockId).slice(0, AUDIT_LIST_LIMIT),
            archives: [...new Set(groups.map((g) => g.archiveName))].slice(0, AUDIT_LIST_LIMIT),
          },
        });
      }
      if (queued.length > 0) {
        await this.audit.record(tx, {
          action: AuditAction.VehiclePhotosQueued,
          outcome: 'SUCCESS',
          target: { type: 'vehicle_photo_queue', id: `${queued.length}` },
          metadata: { photos: queuedPhotosCount, chassisKeys: queued.map((q) => q.key).slice(0, AUDIT_LIST_LIMIT) },
        });
      }

      return {
        attached,
        queued,
        skippedKeys,
        attachedPhotosCount,
        updatedVehiclesCount: attached.filter((a) => a.added > 0).length,
        queuedPhotosCount,
        queuedVinsCount: queued.length,
      };
    });
  }

  async listQueue(query: CursorPageQuery): Promise<CursorPage<QueueEntryResponse>> {
    const rows = await this.db.asCurrentUser((tx) => this.repo.listEntries(tx, query));
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const items: QueueEntryResponse[] = [];
    for (const entry of page) items.push(await this.toQueueEntryResponse(entry));
    return { items, nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null };
  }

  /** Removes a queue entry. Its files stay in storage, unreferenced. */
  async removeQueueEntry(id: string): Promise<void> {
    await this.db.asCurrentUser(async (tx) => {
      const removed = await this.repo.deleteEntry(tx, id);
      if (!removed) throw new NotFoundException('Queue entry not found');
      await this.audit.record(tx, {
        action: AuditAction.VehiclePhotoQueueRemoved,
        outcome: 'SUCCESS',
        target: { type: 'vehicle_photo_queue', id },
        metadata: { chassisKey: removed.chassisKey, photos: removed.fileCount },
      });
    });
  }

  /**
   * Called inside the transaction that creates or updates a vehicle: moves any queued photos
   * for its chassis onto it and deletes the queue entry.
   */
  async autoAttachFromQueue(
    tx: Tx,
    vehicle: { readonly id: string; readonly stockId: string; readonly vinChassis: string },
  ): Promise<AutoMatchResult | null> {
    const entry = await this.repo.findEntryByKey(tx, compactChassisKey(vehicle.vinChassis));
    if (!entry) return null;

    const candidates = entry.files
      .filter((f) => f.storedFile.status !== 'INFECTED')
      .map((f) => ({ storedFileId: f.storedFileId, sha256: f.storedFile.sha256 }));
    const result = await this.appendImages(tx, vehicle.id, candidates);
    await this.repo.deleteEntry(tx, entry.id);
    await this.audit.record(tx, {
      action: AuditAction.VehiclePhotosAutoMatched,
      outcome: 'SUCCESS',
      target: { type: 'vehicle', id: vehicle.id },
      metadata: {
        stockId: vehicle.stockId,
        chassisKey: entry.chassisKey,
        archiveName: entry.archiveName,
        added: result.added,
        duplicates: result.duplicates,
        overLimit: result.overLimit,
      },
    });
    return { entryId: entry.id, added: result.added };
  }

  /** Appends photos to a vehicle (see `planImageAppend`). */
  async appendImages(
    tx: Tx,
    vehicleId: string,
    candidates: readonly ImageCandidate[],
  ): Promise<{ added: number; duplicates: number; overLimit: number }> {
    if (candidates.length === 0) return { added: 0, duplicates: 0, overLimit: 0 };
    const plan = planImageAppend(await this.repo.existingImages(tx, vehicleId), candidates);
    await this.repo.createImages(
      tx,
      plan.accepted.map((img) => ({
        vehicleId,
        sortOrder: img.sortOrder,
        storedFileId: 'storedFileId' in img ? img.storedFileId : null,
        externalUrl: 'url' in img ? img.url : null,
      })),
    );
    if (plan.accepted.length > 0) await this.repo.touchVehicle(tx, vehicleId);
    return { added: plan.accepted.length, duplicates: plan.duplicates, overLimit: plan.overLimit };
  }

  /** Content hashes for uploaded photos, after checking each one exists, is an image and is not infected. */
  async loadImageHashes(tx: Tx, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const files = new Map((await this.repo.findImageFiles(tx, ids)).map((f) => [f.id, f]));
    for (const id of ids) {
      const file = files.get(id);
      if (!file) throw new BadRequestException(`Referenced file ${id} does not exist`);
      if (file.status === 'INFECTED') throw new BadRequestException(`Referenced file ${id} failed malware scanning`);
      if (!file.contentType.startsWith('image/')) {
        throw new BadRequestException(`File ${id} is not an image (${file.contentType})`);
      }
    }
    return new Map([...files.values()].map((f) => [f.id, f.sha256]));
  }

  private async queuePhotos(
    tx: Tx,
    group: { readonly key: string; readonly chassisKey: string; readonly archiveName: string },
    candidates: readonly ImageCandidate[],
    savedByUserId: string,
  ): Promise<QueuedPhotosItem> {
    const displayKey = group.key.trim();
    const existing = await this.repo.findEntryByKey(tx, group.chassisKey);
    let entryId: string;
    if (existing) {
      entryId = existing.id;
      await this.repo.refreshEntry(tx, entryId, { displayKey, archiveName: group.archiveName, savedByUserId });
    } else {
      entryId = (
        await this.repo.createEntry(tx, {
          chassisKey: group.chassisKey,
          displayKey,
          archiveName: group.archiveName,
          savedByUserId,
        })
      ).id;
    }

    const plan = planImageAppend(
      (existing?.files ?? []).map((f) => ({ sortOrder: f.sortOrder, sha256: f.storedFile.sha256, externalUrl: null })),
      candidates,
    );
    await this.repo.addEntryFiles(
      tx,
      plan.accepted.flatMap((img) =>
        'storedFileId' in img ? [{ entryId, storedFileId: img.storedFileId, sortOrder: img.sortOrder }] : [],
      ),
    );
    return { key: group.key, entryId, added: plan.accepted.length, duplicates: plan.duplicates, overLimit: plan.overLimit };
  }

  private async toQueueEntryResponse(entry: QueueEntryWithFiles): Promise<QueueEntryResponse> {
    const photos = [];
    for (const f of entry.files) {
      const file = f.storedFile;
      const url =
        file.status === 'CLEAN'
          ? (
              await this.storage.createReadUrl(file.container, file.blobName, {
                ttlSeconds: PHOTO_URL_TTL_SECONDS,
                downloadName: file.originalName,
              })
            ).url
          : null;
      photos.push({ storedFileId: file.id, status: file.status, url });
    }
    return {
      id: entry.id,
      chassisKey: entry.chassisKey,
      displayKey: entry.displayKey,
      archiveName: entry.archiveName,
      savedBy: entry.savedBy.fullName,
      savedByEmail: entry.savedBy.email,
      savedAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      photos,
    };
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('VehiclePhotosService requires an authenticated principal');
    return principal;
  }
}

function targetsByKey(rows: readonly PhotoTargetRow[]): Map<string, PhotoTargetRow> {
  const grouped = new Map<string, PhotoTargetRow[]>();
  for (const row of rows) grouped.set(row.chassisKey, [...(grouped.get(row.chassisKey) ?? []), row]);
  const picked = new Map<string, PhotoTargetRow>();
  for (const [key, candidates] of grouped) {
    const target = pickPhotoTarget(candidates);
    if (target) picked.set(key, target);
  }
  return picked;
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
