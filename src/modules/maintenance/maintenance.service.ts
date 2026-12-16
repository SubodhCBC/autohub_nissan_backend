import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';

const PURGE_INTERVAL_MS = 60 * 60_000;
/** Rows deleted per table per run; keeps each run well inside the transaction timeout. */
const BATCH = 5_000;
/** Arbitrary constant identifying this job's advisory lock. */
export const PURGE_LOCK_KEY = 4_242_001;
/** The released-file purge's own lock (4_242_002 is the vehicle expiry worker's). */
export const FILE_PURGE_LOCK_KEY = 4_242_003;
/** The upload-intent purge's own lock. */
export const UPLOAD_INTENT_PURGE_LOCK_KEY = 4_242_004;

export interface PurgeResult {
  readonly ran: boolean;
  readonly sessions: number;
  readonly refreshTokens: number;
  readonly authChallenges: number;
  readonly mailOutbox: number;
  readonly idempotencyKeys: number;
}

/** Released files are deleted this long after release, so an in-flight request can still use them. */
const RELEASE_GRACE = '24 hours';
/** Files (and blobs) deleted per run. */
const FILE_BATCH = 200;
/** Completed upload intents are kept this long (support questions); the audit log keeps the rest. */
const INTENT_RETENTION = '7 days';
/** Longer than the upload link plus its completion grace (15 min + 30 min). */
const ABANDONED_INTENT_AFTER = '2 hours';

/**
 * Housekeeping for tables that would otherwise grow forever.
 *
 * Runs hourly on every replica, but a transaction-scoped advisory lock means
 * only one replica purges at a time; the others skip that round.
 *
 * Retention:
 *   refresh_tokens   48 h after expiry
 *   auth_challenges  48 h after expiry (the reset-code daily cap reads the last 24 h)
 *   sessions         30 days after expiry or revocation (refresh tokens cascade)
 *   mail_outbox      7 days after delivery, 30 days after it was abandoned
 *   idempotency_keys when they expire (24 h after the first request)
 *   stored_files     24 h after release (photos dropped from the auto-match queue), if nothing
 *                    references them by then; the blob is deleted with the row
 *   file_upload_intents  7 days after completion; never-completed ones 2 h after their link
 *                    expired, with any blob the browser left (a rejected upload's blob too)
 *
 * audit_logs are NOT purged here: the table is append-only for every role.
 * Retention is an archival process (README → Operations).
 */
@Injectable()
export class MaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: BlobStorageService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.purgeSafely(), PURGE_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  purge(): Promise<PurgeResult> {
    return this.db.asSystem(async (tx) => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(${PURGE_LOCK_KEY}) AS acquired`;
      if (!lock?.acquired) return { ran: false, sessions: 0, refreshTokens: 0, authChallenges: 0, mailOutbox: 0, idempotencyKeys: 0 };

      const refreshTokens = await tx.$executeRaw`
        DELETE FROM "refresh_tokens" WHERE "id" IN (
          SELECT "id" FROM "refresh_tokens" WHERE "expires_at" < now() - interval '48 hours' LIMIT ${BATCH})`;
      const authChallenges = await tx.$executeRaw`
        DELETE FROM "auth_challenges" WHERE "id" IN (
          SELECT "id" FROM "auth_challenges" WHERE "expires_at" < now() - interval '48 hours' LIMIT ${BATCH})`;
      const sessions = await tx.$executeRaw`
        DELETE FROM "sessions" WHERE "id" IN (
          SELECT "id" FROM "sessions"
           WHERE "expires_at" < now() - interval '30 days' OR "revoked_at" < now() - interval '30 days'
           LIMIT ${BATCH})`;
      const mailOutbox = await tx.$executeRaw`
        DELETE FROM "mail_outbox" WHERE "id" IN (
          SELECT "id" FROM "mail_outbox"
           WHERE "sent_at" < now() - interval '7 days' OR "failed_at" < now() - interval '30 days'
           LIMIT ${BATCH})`;
      const idempotencyKeys = await tx.$executeRaw`
        DELETE FROM "idempotency_keys" WHERE "id" IN (
          SELECT "id" FROM "idempotency_keys" WHERE "expires_at" < now() LIMIT ${BATCH})`;
      return { ran: true, sessions, refreshTokens, authChallenges, mailOutbox, idempotencyKeys };
    });
  }

  /**
   * Deletes released files nothing references any more, row and blob. Each file goes in its own
   * transaction: the row is deleted, then the blob, then the transaction commits, so a failed blob
   * delete keeps the row (retried next run) and no row is ever left pointing at a deleted blob.
   * Releases of files that are referenced again (moved onto a vehicle) are dropped.
   */
  async purgeReleasedFiles(): Promise<{ ran: boolean; deleted: number; kept: number }> {
    const due = await this.db.asSystem(async (tx) => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(${FILE_PURGE_LOCK_KEY}) AS acquired`;
      if (!lock?.acquired) return null;
      const kept = await tx.$executeRaw`
        DELETE FROM "stored_file_releases" r
         WHERE EXISTS (SELECT 1 FROM "vehicle_images" x WHERE x."stored_file_id" = r."stored_file_id")
            OR EXISTS (SELECT 1 FROM "vehicle_documents" x WHERE x."stored_file_id" = r."stored_file_id")
            OR EXISTS (SELECT 1 FROM "purchase_documents" x WHERE x."stored_file_id" = r."stored_file_id")
            OR EXISTS (SELECT 1 FROM "vehicle_photo_queue_files" x WHERE x."stored_file_id" = r."stored_file_id")`;
      const rows = await tx.$queryRaw<{ id: string; container: string; blob_name: string }[]>`
        SELECT f."id", f."container", f."blob_name"
          FROM "stored_file_releases" r JOIN "stored_files" f ON f."id" = r."stored_file_id"
         WHERE r."released_at" < now() - ${RELEASE_GRACE}::interval
         ORDER BY r."released_at"
         LIMIT ${FILE_BATCH}`;
      return { rows, kept };
    });
    if (!due) return { ran: false, deleted: 0, kept: 0 };

    let deleted = 0;
    for (const file of due.rows) {
      try {
        await this.db.asSystem(async (tx) => {
          // Re-check inside the delete: a vehicle may have taken the file since the scan (FK RESTRICT).
          const gone = await tx.$executeRaw`
            DELETE FROM "stored_files" f
             WHERE f."id" = ${file.id}::uuid
               AND EXISTS (SELECT 1 FROM "stored_file_releases" r WHERE r."stored_file_id" = f."id")`;
          if (gone === 1) await this.storage.delete(file.container, file.blob_name);
        });
        deleted += 1;
      } catch (error) {
        this.logger.warn(`Released file ${file.id} not purged: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ran: true, deleted, kept: due.kept };
  }

  /**
   * Deletes old upload intents. A stored intent's blob belongs to its stored file and stays; a
   * rejected or abandoned intent's blob (if any) is deleted first, and the row only after that, so a
   * failed blob delete is retried next run.
   */
  async purgeUploadIntents(): Promise<{ ran: boolean; deleted: number }> {
    const due = await this.db.asSystem(async (tx) => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(${UPLOAD_INTENT_PURGE_LOCK_KEY}) AS acquired`;
      if (!lock?.acquired) return null;
      return tx.$queryRaw<{ id: string; container: string; blob_name: string; stored: boolean }[]>`
        SELECT "id", "container", "blob_name", ("outcome" = 'STORED') AS stored
          FROM "file_upload_intents"
         WHERE "completed_at" < now() - ${INTENT_RETENTION}::interval
            OR ("completed_at" IS NULL AND "expires_at" < now() - ${ABANDONED_INTENT_AFTER}::interval)
         ORDER BY "created_at"
         LIMIT ${FILE_BATCH}`;
    });
    if (!due) return { ran: false, deleted: 0 };

    let deleted = 0;
    for (const intent of due) {
      try {
        if (!intent.stored) await this.storage.delete(intent.container, intent.blob_name);
        await this.db.asSystem((tx) => tx.fileUploadIntent.deleteMany({ where: { id: intent.id } }));
        deleted += 1;
      } catch (error) {
        this.logger.warn(`Upload intent ${intent.id} not purged: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ran: true, deleted };
  }

  private async purgeSafely(): Promise<void> {
    try {
      const result = await this.purge();
      if (result.ran) this.logger.log({ message: 'Purged expired rows', ...result });
      const files = await this.purgeReleasedFiles();
      if (files.ran && (files.deleted > 0 || files.kept > 0)) {
        this.logger.log({ message: 'Purged released files', ...files });
      }
      const intents = await this.purgeUploadIntents();
      if (intents.ran && intents.deleted > 0) this.logger.log({ message: 'Purged upload intents', ...intents });
    } catch (error) {
      this.logger.warn(`Maintenance purge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
