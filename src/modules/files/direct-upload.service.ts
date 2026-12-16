import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RequestContext } from '../../common/context/request-context.js';
import { AppConfig } from '../../config/app-config.js';
import { DatabaseService } from '../../database/database.service.js';
import type { FileUploadIntent } from '../../generated/prisma/client.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { BlobStorageService, type SignedUrl } from '../storage/blob-storage.service.js';
import { inspectDirectUpload, RejectedFileError, sanitizeFileName, type DirectUploadContentType } from './file-inspector.js';
import { FilesService, toFileResponse, type FileResponse } from './files.service.js';

/** How long the browser has to start its PUT. */
const UPLOAD_URL_TTL_SECONDS = 15 * 60;
/**
 * After its upload link expires, an intent can still be completed for this long (a slow upload that
 * started in time). Until then a malware-scan result for its blob is retried, not dropped.
 */
export const INTENT_COMPLETE_GRACE_MS = 30 * 60_000;
/** Completions checked at once: each holds one photo (at most UPLOAD_MAX_BYTES) in memory. */
const COMPLETE_CONCURRENCY = 4;

const EXTENSIONS: Record<DirectUploadContentType, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export interface UploadUrlRequest {
  readonly name: string;
  readonly contentType: DirectUploadContentType;
  readonly sizeBytes: number;
}

export interface UploadUrlResponse {
  /** Pass to POST /files/complete; becomes the stored file's id. */
  readonly fileId: string;
  readonly uploadUrl: string;
  readonly method: 'PUT';
  /** Send exactly these headers with the PUT. */
  readonly headers: { readonly 'x-ms-blob-type': 'BlockBlob'; readonly 'Content-Type': string };
  readonly expiresAt: Date;
}

export type CompleteUploadItem =
  | { readonly fileId: string; readonly outcome: 'STORED'; readonly file: FileResponse }
  | { readonly fileId: string; readonly outcome: 'REJECTED'; readonly reason: string }
  /** The blob is not there yet and the link has not expired: upload it, then complete again. */
  | { readonly fileId: string; readonly outcome: 'NOT_UPLOADED'; readonly reason: string };

/**
 * Photos the browser uploads straight to Blob Storage, so the bytes never pass through the API:
 *
 *  1. `createUploadUrls`: one intent row and one create-only SAS URL per photo, for a blob name the
 *     server picks, in the quarantine container (the clean one with MALWARE_SCAN_MODE=dev-bypass).
 *  2. The browser PUTs each photo.
 *  3. `complete`: the server checks each blob (size, real type, full decode), fixes its headers and
 *     writes the `stored_files` row (PENDING_SCAN, until Defender's result arrives as usual).
 *
 * Unlike uploads through POST /files, the photo is not re-encoded: its EXIF metadata stays.
 */
@Injectable()
export class DirectUploadService {
  constructor(
    private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly storage: BlobStorageService,
    private readonly files: FilesService,
    private readonly audit: AuditService,
  ) {}

  async createUploadUrls(requests: readonly UploadUrlRequest[]): Promise<{ readonly items: UploadUrlResponse[] }> {
    const principal = this.requirePrincipal();
    const maxBytes = this.config.storage.uploadMaxBytes;
    const tooLarge = requests.find((r) => r.sizeBytes > maxBytes);
    if (tooLarge) {
      throw new BadRequestException(`${tooLarge.name} is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB, the most accepted per file`);
    }
    const released = this.config.storage.malwareScanMode === 'dev-bypass';
    const container = released ? this.config.storage.cleanContainer : this.config.storage.quarantineContainer;
    const now = new Date();
    const prefix = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    const planned = requests.map((request) => {
      const id = randomUUID();
      const extension = EXTENSIONS[request.contentType];
      return { request, id, blobName: `${prefix}/${id}.${extension}`, originalName: sanitizeFileName(request.name, extension) };
    });
    const signed: SignedUrl[] = [];
    for (const item of planned) {
      signed.push(await this.storage.createUploadUrl(container, item.blobName, { ttlSeconds: UPLOAD_URL_TTL_SECONDS }));
    }

    await this.db.asCurrentUser(async (tx) => {
      // createMany: no RETURNING, so nothing depends on the SELECT policy.
      await tx.fileUploadIntent.createMany({
        data: planned.map((item, i) => ({
          id: item.id,
          ownerUserId: principal.userId,
          container,
          blobName: item.blobName,
          originalName: item.originalName,
          declaredContentType: item.request.contentType,
          declaredSizeBytes: item.request.sizeBytes,
          expiresAt: signed[i]!.expiresAt,
          createdAt: now,
        })),
      });
      await this.audit.record(tx, {
        action: AuditAction.FileUploadUrlsIssued,
        outcome: 'SUCCESS',
        metadata: { count: planned.length, totalBytes: requests.reduce((sum, r) => sum + r.sizeBytes, 0) },
      });
    });

    return {
      items: planned.map((item, i) => ({
        fileId: item.id,
        uploadUrl: signed[i]!.url,
        method: 'PUT',
        headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': item.request.contentType },
        expiresAt: signed[i]!.expiresAt,
      })),
    };
  }

  /**
   * Checks the uploaded blobs and records the good ones. Safe to repeat: an intent completed before
   * returns the same result again.
   */
  async complete(fileIds: readonly string[]): Promise<{ readonly items: CompleteUploadItem[] }> {
    const principal = this.requirePrincipal();
    const ids = [...new Set(fileIds)];
    const intents = new Map(
      (await this.db.asCurrentUser((tx) => tx.fileUploadIntent.findMany({ where: { id: { in: ids } } }))).map((i) => [i.id, i]),
    );
    // RLS shows only the caller's own intents: someone else's id is simply unknown.
    const unknown = ids.find((id) => !intents.has(id));
    if (unknown) throw new NotFoundException(`Upload ${unknown} not found`);

    const results = new Map<string, CompleteUploadItem>();
    const queue = [...intents.values()];
    const worker = async () => {
      for (let intent = queue.shift(); intent; intent = queue.shift()) {
        results.set(intent.id, await this.completeOne(intent, principal));
      }
    };
    await Promise.all(Array.from({ length: Math.min(COMPLETE_CONCURRENCY, queue.length) }, worker));
    return { items: ids.map((id) => results.get(id)!) };
  }

  private async completeOne(
    intent: FileUploadIntent,
    owner: { readonly userId: string; readonly dealerId: string | null },
  ): Promise<CompleteUploadItem> {
    if (intent.completedAt) return this.previousResult(intent);

    const now = Date.now();
    const info = await this.storage.getBlobInfo(intent.container, intent.blobName);
    if (!info) {
      return now < intent.expiresAt.getTime()
        ? { fileId: intent.id, outcome: 'NOT_UPLOADED', reason: 'The file has not been uploaded yet' }
        : this.reject(intent, 'The file was not uploaded before the upload link expired');
    }
    if (now > intent.expiresAt.getTime() + INTENT_COMPLETE_GRACE_MS) {
      return this.reject(intent, 'The upload was completed too late; request a new upload link');
    }
    const maxBytes = this.config.storage.uploadMaxBytes;
    if (info.sizeBytes > maxBytes) return this.reject(intent, `The file is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB`);
    if (info.sizeBytes !== intent.declaredSizeBytes) {
      return this.reject(intent, `The file is ${info.sizeBytes} bytes, not the ${intent.declaredSizeBytes} bytes declared`);
    }

    const data = await this.storage.download(intent.container, intent.blobName, info.etag);
    let inspected;
    try {
      inspected = await inspectDirectUpload(data);
    } catch (error) {
      if (!(error instanceof RejectedFileError)) throw error;
      return this.reject(intent, error.message);
    }
    await this.storage.setHeaders(intent.container, intent.blobName, info.etag, inspected.contentType);

    const stored = await this.db.asCurrentUser(async (tx) => {
      // Conditional, so two concurrent completions of one intent record it once.
      const { count } = await tx.fileUploadIntent.updateMany({
        where: { id: intent.id, completedAt: null },
        data: { completedAt: new Date(), outcome: 'STORED' },
      });
      if (count === 0) return null;
      const [row] = await this.files.recordStoredFiles(
        tx,
        [
          {
            id: intent.id,
            container: intent.container,
            blobName: intent.blobName,
            released: intent.container === this.config.storage.cleanContainer,
            originalName: sanitizeFileName(intent.originalName, inspected.extension),
            contentType: inspected.contentType,
            sizeBytes: data.length,
            sha256: createHash('sha256').update(data).digest('hex'),
            image: inspected.image,
          },
        ],
        owner,
      );
      return row!;
    });
    if (!stored) return this.previousResult(await this.reload(intent.id));
    return { fileId: intent.id, outcome: 'STORED', file: toFileResponse(stored) };
  }

  /** Marks the intent rejected, then deletes whatever blob it has. */
  private async reject(intent: FileUploadIntent, reason: string): Promise<CompleteUploadItem> {
    const recorded = await this.db.asCurrentUser(async (tx) => {
      const { count } = await tx.fileUploadIntent.updateMany({
        where: { id: intent.id, completedAt: null },
        data: { completedAt: new Date(), outcome: 'REJECTED', rejectionReason: reason },
      });
      if (count === 1) {
        await this.audit.record(tx, {
          action: AuditAction.FileRejected,
          outcome: 'DENIED',
          target: { type: 'file_upload', id: intent.id },
          metadata: { reason, direct: true },
        });
      }
      return count === 1;
    });
    if (!recorded) return this.previousResult(await this.reload(intent.id));
    // Best effort: the maintenance job deletes it again when it purges the intent.
    await this.storage.delete(intent.container, intent.blobName).catch(() => undefined);
    return { fileId: intent.id, outcome: 'REJECTED', reason };
  }

  private async previousResult(intent: FileUploadIntent): Promise<CompleteUploadItem> {
    if (intent.outcome === 'REJECTED') {
      return { fileId: intent.id, outcome: 'REJECTED', reason: intent.rejectionReason ?? 'The file was rejected' };
    }
    return { fileId: intent.id, outcome: 'STORED', file: await this.files.findOne(intent.id) };
  }

  private reload(id: string): Promise<FileUploadIntent> {
    return this.db.asCurrentUser((tx) => tx.fileUploadIntent.findUniqueOrThrow({ where: { id } }));
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('DirectUploadService requires an authenticated principal');
    return principal;
  }
}
