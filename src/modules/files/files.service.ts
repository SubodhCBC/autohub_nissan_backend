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
import { DatabaseService } from '../../database/database.service.js';
import type { FileStatus, StoredFile } from '../../generated/prisma/client.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { BlobStorageService, type SignedUrl } from '../storage/blob-storage.service.js';
import { inspectAndSanitize, RejectedFileError, sanitizeFileName } from './file-inspector.js';

/** Download links live for five minutes (Security proposal §3.3). */
const DOWNLOAD_URL_TTL_SECONDS = 300;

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
    const principal = RequestContext.principal();
    if (!principal) throw new Error('FilesService requires an authenticated principal');

    let inspected;
    try {
      inspected = await inspectAndSanitize(file.buffer);
    } catch (error) {
      if (!(error instanceof RejectedFileError)) throw error;
      await this.audit.recordStandalone({
        action: AuditAction.FileRejected,
        outcome: 'DENIED',
        metadata: { reason: error.message, sizeBytes: file.buffer.length },
      });
      throw new UnsupportedMediaTypeException(error.message);
    }

    const id = randomUUID();
    const now = new Date();
    const blobName = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}.${inspected.extension}`;
    const releaseWithoutScan = this.config.storage.malwareScanMode === 'dev-bypass';
    const container = releaseWithoutScan ? this.config.storage.cleanContainer : this.config.storage.quarantineContainer;

    // Storage first: a failed DB write leaves only an unreferenced blob that
    // lifecycle rules delete — never a database row pointing at nothing.
    await this.storage.upload(container, blobName, inspected.data, inspected.contentType);

    const stored = await this.db.asCurrentUser(async (tx) => {
      const created = await tx.storedFile.create({
        data: {
          id,
          ownerUserId: principal.userId,
          dealerId: principal.dealerId,
          status: releaseWithoutScan ? 'CLEAN' : 'PENDING_SCAN',
          container,
          blobName,
          originalName: sanitizeFileName(file.originalname, inspected.extension),
          contentType: inspected.contentType,
          sizeBytes: inspected.data.length,
          sha256: createHash('sha256').update(inspected.data).digest('hex'),
        },
      });
      await this.audit.record(tx, {
        action: AuditAction.FileUploaded,
        outcome: 'SUCCESS',
        target: { type: 'file', id },
        metadata: { contentType: created.contentType, sizeBytes: created.sizeBytes, scan: releaseWithoutScan ? 'skipped-dev' : 'pending' },
      });
      return created;
    });
    return toFileResponse(stored);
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

  private async findVisible(id: string): Promise<StoredFile> {
    const file = await this.db.asCurrentUser((tx) => tx.storedFile.findUnique({ where: { id } }));
    if (!file) throw new NotFoundException('File not found');
    return file;
  }
}

function toFileResponse(file: StoredFile): FileResponse {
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
