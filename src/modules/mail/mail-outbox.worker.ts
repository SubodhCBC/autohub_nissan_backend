import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { FieldEncryption } from '../../common/crypto/field-encryption.service.js';
import { DatabaseService } from '../../database/database.service.js';
import { outboxAad } from './mail.service.js';
import { MailTransport, type MailMessage } from './mail-transport.js';

const POLL_INTERVAL_MS = 3_000;
const BATCH_SIZE = 10;
/** A claimed message is invisible to other replicas for this long (crash safety). */
const LEASE_SECONDS = 120;
/** After this many failed attempts the message is parked (failed_at) and an error is logged. */
export const MAX_DELIVERY_ATTEMPTS = 8;

interface ClaimedRow {
  id: string;
  payload_ciphertext: string;
  attempts: number;
}

/**
 * Delivers the mail outbox. Safe with any number of replicas: each batch is
 * claimed with `FOR UPDATE SKIP LOCKED` and leased, so a message is processed
 * by one worker at a time; a crash mid-send only delays it until the lease ends
 * (at-least-once delivery).
 */
@Injectable()
export class MailOutboxWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MailOutboxWorker.name);
  private timer: NodeJS.Timeout | undefined;
  /** Serialises drains in this process, so `drain()` returns only when nothing is in flight. */
  private running: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: DatabaseService,
    private readonly encryption: FieldEncryption,
    private readonly transport: MailTransport,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.drain().catch(() => undefined), POLL_INTERVAL_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running.catch(() => undefined);
  }

  /** Delivers every due message. Returns how many were sent. */
  drain(): Promise<number> {
    const run = this.running.then(() => this.deliverDue());
    this.running = run.catch((error: unknown) => {
      this.logger.error(`Mail outbox drain failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return run;
  }

  private async deliverDue(): Promise<number> {
    let sent = 0;
    for (;;) {
      const batch = await this.claimBatch();
      for (const row of batch) {
        if (await this.deliver(row)) sent++;
      }
      if (batch.length < BATCH_SIZE) return sent;
    }
  }

  private claimBatch(): Promise<ClaimedRow[]> {
    return this.db.asSystem(
      (tx) => tx.$queryRaw<ClaimedRow[]>`
        UPDATE "mail_outbox"
           SET "attempts" = "attempts" + 1,
               "next_attempt_at" = clock_timestamp() + make_interval(secs => ${LEASE_SECONDS})
         WHERE "id" IN (
           SELECT "id" FROM "mail_outbox"
            WHERE "sent_at" IS NULL AND "failed_at" IS NULL AND "next_attempt_at" <= clock_timestamp()
            ORDER BY "next_attempt_at"
            LIMIT ${BATCH_SIZE}
            FOR UPDATE SKIP LOCKED)
        RETURNING "id", "payload_ciphertext", "attempts"`,
    );
  }

  private async deliver(row: ClaimedRow): Promise<boolean> {
    try {
      const message = JSON.parse(this.encryption.decrypt(row.payload_ciphertext, outboxAad(row.id))) as MailMessage;
      await this.transport.send(message);
      await this.db.asSystem((tx) =>
        tx.mailOutbox.updateMany({ where: { id: row.id }, data: { sentAt: new Date(), lastError: null } }),
      );
      return true;
    } catch (error) {
      await this.recordFailure(row, error);
      return false;
    }
  }

  private async recordFailure(row: ClaimedRow, error: unknown): Promise<void> {
    const lastError = describeError(error);
    const giveUp = row.attempts >= MAX_DELIVERY_ATTEMPTS;
    // Exponential backoff: 30 s, 1 min, 2 min, ... capped at 1 h.
    const delayMs = Math.min(30_000 * 2 ** (row.attempts - 1), 3_600_000);
    await this.db.asSystem((tx) =>
      tx.mailOutbox.updateMany({
        where: { id: row.id },
        data: giveUp
          ? { failedAt: new Date(), lastError }
          : { nextAttemptAt: new Date(Date.now() + delayMs), lastError },
      }),
    );
    const log = `Mail ${row.id} attempt ${row.attempts}/${MAX_DELIVERY_ATTEMPTS} failed: ${lastError}`;
    if (giveUp) this.logger.error(`${log} — giving up`);
    else this.logger.warn(log);
  }
}

/** Error class, code and HTTP status only — provider messages can echo the recipient. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const details = error as Error & { code?: unknown; statusCode?: unknown };
  return [error.name, details.code, details.statusCode]
    .filter((part): part is string | number => typeof part === 'string' || typeof part === 'number')
    .join(' ')
    .slice(0, 300);
}
