import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RequestContext } from '../../common/context/request-context.js';
import { AppConfig } from '../../config/app-config.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { FileStatus, StoredFile } from '../../generated/prisma/client.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { BlobStorageService, type SignedUrl } from '../storage/blob-storage.service.js';
import { inspectAndSanitize, RejectedFileError, sanitizeFileName, type ImageSize, type InspectedFile } from './file-inspector.js';

/** Download links live for five minutes (Security proposal §3.3). */
const DOWNLOAD_URL_TTL_SECONDS = 300;
const MAX_BATCH_FILES = 20;

export interface FileResponse {
  id: string;
  status: FileStatus;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: Date;
}

export interface UploadedFile {
  readonly originalname: string;
  readonly buffer: Buffer;
}

/** A sanitised file already in storage whose `stored_files` row is not written yet. */
export interface PreparedStoredFile {
  readonly id: string;
  readonly container: string;
  readonly blobName: string;
  /** Stored straight into the clean container (MALWARE_SCAN_MODE=dev-bypass). */
  readonly released: boolean;
  readonly originalName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  /** Pixel size for images; null for documents. */
  readonly image: ImageSize | null;
}

/**
 * Upload pipeline:
 *   size limit (multer) → magic-byte allow-list → image re-encode (EXIF/GPS
 *   stripped) / PDF active-content check → SHA-256 → quarantine container →
 *   Defender for Storage scan → clean container → 5-minute read-only link.
 *
 * Who may read a file is decided by PostgreSQL RLS (owner, same dealership, staff).
 */
@Injectable()
export class FilesService {
  constructor(
    private readonly config: AppConfig,
    private readonly db: DatabaseService,
    private readonly storage: BlobStorageService,
    private readonly audit: AuditService,
  ) {}

  async upload(file: UploadedFile | undefined): Promise<FileResponse> {
    if (!file?.buffer?.length) throw new BadRequestException('A file is required (multipart field "file")');
    const [stored] = await this.uploadMany([file]);
    return stored!;
  }

  async uploadBatch(files: readonly UploadedFile[] | undefined): Promise<{ readonly items: FileResponse[] }> {
    if (!files?.length) throw new BadRequestException('At least one file is required (multipart field "files")');
    if (files.length > MAX_BATCH_FILES) {
      throw new BadRequestException(`At most ${MAX_BATCH_FILES} files may be uploaded per batch`);
    }
    if (files.some((file) => !file?.buffer?.length)) {
      throw new BadRequestException('All uploaded files must be non-empty');
    }
    return { items: await this.uploadMany(files) };
  }

  async findOne(id: string): Promise<FileResponse> {
    return toFileResponse(await this.findVisible(id));
  }

  /** Ownership is checked on every request: RLS returns nothing for other tenants' files. */
  async createDownloadUrl(id: string): Promise<SignedUrl> {
    const file = await this.findVisible(id);
    if (file.status !== 'CLEAN') {
      throw new ConflictException(
        file.status === 'PENDING_SCAN' ? 'The file is still being scanned for malware' : 'The file is not available',
      );
    }

    const signed = await this.storage.createReadUrl(file.container, file.blobName, {
      ttlSeconds: DOWNLOAD_URL_TTL_SECONDS,
      downloadName: file.originalName,
    });
    await this.db.asCurrentUser((tx) =>
      this.audit.record(tx, { action: AuditAction.FileDownloadIssued, outcome: 'SUCCESS', target: { type: 'file', id } }),
    );
    return signed;
  }

  /**
   * Runs one file through the upload pipeline up to storage: magic-byte allow-list, image re-encode
   * (EXIF/GPS stripped) or PDF check, SHA-256, then the quarantine container (or the clean one with
   * MALWARE_SCAN_MODE=dev-bypass). No database row is written: pass the result to `recordStoredFiles`
   * inside the transaction that uses the file, or to `discardStoredBlobs` if it is not used.
   *
   * Throws `RejectedFileError` when the content is not accepted; nothing is stored then.
   */
  async storeBlob(data: Buffer, originalName: string): Promise<PreparedStoredFile> {
    return this.putBlob(originalName, await inspectAndSanitize(data));
  }

  /**
   * Creates the `stored_files` rows for blobs from `storeBlob`, with an audit entry each. `owner` is
   * the uploading user, or null for files the system stores itself (needs SYSTEM scope under RLS).
   */
  async recordStoredFiles(
    tx: Tx,
    files: readonly PreparedStoredFile[],
    owner: { readonly userId: string; readonly dealerId: string | null } | null,
  ): Promise<StoredFile[]> {
    const created: StoredFile[] = [];
    for (const item of files) {
      const row = await tx.storedFile.create({
        data: {
          id: item.id,
          ownerUserId: owner?.userId ?? null,
          dealerId: owner?.dealerId ?? null,
          status: item.released ? 'CLEAN' : 'PENDING_SCAN',
          container: item.container,
          blobName: item.blobName,
          originalName: item.originalName,
          contentType: item.contentType,
          sizeBytes: item.sizeBytes,
          sha256: item.sha256,
          imageWidth: item.image?.width ?? null,
          imageHeight: item.image?.height ?? null,
        },
      });
      await this.audit.record(tx, {
        action: AuditAction.FileUploaded,
        outcome: 'SUCCESS',
        target: { type: 'file', id: item.id },
        metadata: {
          contentType: row.contentType,
          sizeBytes: row.sizeBytes,
          scan: item.released ? 'skipped-dev' : 'pending',
          ...(owner ? {} : { source: 'system' }),
        },
      });
      created.push(row);
    }
    return created;
  }

  /** Deletes blobs from `storeBlob` whose database rows were never written. Best effort. */
  async discardStoredBlobs(files: readonly PreparedStoredFile[]): Promise<void> {
    await Promise.allSettled(files.map((file) => this.storage.delete(file.container, file.blobName)));
  }

  private async uploadMany(files: readonly UploadedFile[]): Promise<FileResponse[]> {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('FilesService requires an authenticated principal');

    // Inspect every file before touching storage so a rejected file leaves no orphaned blobs.
    const prepared = await Promise.all(
      files.map(async (file) => {
        try {
          const inspected = await inspectAndSanitize(file.buffer);
          return { file, inspected };
        } catch (error) {
          if (!(error instanceof RejectedFileError)) throw error;
          await this.audit.recordStandalone({
            action: AuditAction.FileRejected,
            outcome: 'DENIED',
            metadata: { reason: error.message, sizeBytes: file.buffer.length },
          });
          throw new UnsupportedMediaTypeException(error.message);
        }
      }),
    );

    const uploaded = await Promise.all(prepared.map(({ file, inspected }) => this.putBlob(file.originalname, inspected)));
    const storedRows = await this.db.asCurrentUser((tx) =>
      this.recordStoredFiles(tx, uploaded, { userId: principal.userId, dealerId: principal.dealerId }),
    );
    return storedRows.map(toFileResponse);
  }

  private async putBlob(originalName: string, inspected: InspectedFile): Promise<PreparedStoredFile> {
    const released = this.config.storage.malwareScanMode === 'dev-bypass';
    const container = released ? this.config.storage.cleanContainer : this.config.storage.quarantineContainer;
    const now = new Date();
    const prefix = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const id = randomUUID();
    const blobName = `${prefix}/${id}.${inspected.extension}`;
    await this.storage.upload(container, blobName, inspected.data, inspected.contentType);
    return {
      id,
      container,
      blobName,
      released,
      originalName: sanitizeFileName(originalName, inspected.extension),
      contentType: inspected.contentType,
      sizeBytes: inspected.data.length,
      sha256: createHash('sha256').update(inspected.data).digest('hex'),
      image: inspected.image,
    };
  }

  private async findVisible(id: string): Promise<StoredFile> {
    const file = await this.db.asCurrentUser((tx) => tx.storedFile.findUnique({ where: { id } }));
    if (!file) throw new NotFoundException('File not found');
    return file;
  }
}

export function toFileResponse(file: StoredFile): FileResponse {
  return {
    id: file.id,
    status: file.status,
    originalName: file.originalName,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    createdAt: file.createdAt,
  };
}
