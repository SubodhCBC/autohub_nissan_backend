import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';

const PURGE_INTERVAL_MS = 60 * 60_000;
/** Rows deleted per table per run; keeps each run well inside the transaction timeout. */
const BATCH = 5_000;
/** Arbitrary constant identifying this job's advisory lock. */
export const PURGE_LOCK_KEY = 4_242_001;

export interface PurgeResult {
  readonly ran: boolean;
  readonly sessions: number;
  readonly refreshTokens: number;
  readonly authChallenges: number;
  readonly mailOutbox: number;
}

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
 *
 * audit_logs are NOT purged here: the table is append-only for every role.
 * Retention is an archival process (README → Operations).
 */
@Injectable()
export class MaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly db: DatabaseService) {}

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
      if (!lock?.acquired) return { ran: false, sessions: 0, refreshTokens: 0, authChallenges: 0, mailOutbox: 0 };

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
      return { ran: true, sessions, refreshTokens, authChallenges, mailOutbox };
    });
  }

  private async purgeSafely(): Promise<void> {
    try {
      const result = await this.purge();
      if (result.ran) this.logger.log({ message: 'Purged expired rows', ...result });
    } catch (error) {
      this.logger.warn(`Maintenance purge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
