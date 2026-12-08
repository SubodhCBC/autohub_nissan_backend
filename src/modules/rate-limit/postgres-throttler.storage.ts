import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { DatabaseService } from '../../database/database.service.js';

interface RateLimitRow {
  total_hits: number;
  seconds_to_expire: number;
  is_blocked: boolean;
  seconds_to_block_expire: number;
}

const PURGE_INTERVAL_MS = 10 * 60_000;

/**
 * Rate-limit counters in PostgreSQL, so every replica shares one budget
 * (an in-memory store would multiply the limit by the replica count).
 *
 * Each hit is ONE atomic call to `app.rate_limit_hit()` (see the
 * security_baseline migration); the table holds no tenant data.
 */
@Injectable()
export class PostgresThrottlerStorage implements ThrottlerStorage, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PostgresThrottlerStorage.name);
  private purgeTimer: NodeJS.Timeout | undefined;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit(): void {
    this.purgeTimer = setInterval(() => void this.purgeExpired(), PURGE_INTERVAL_MS);
    this.purgeTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.purgeTimer);
  }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string) {
    const [row] = await this.db.nonTenant.$queryRaw<RateLimitRow[]>`
      SELECT * FROM app.rate_limit_hit(${`${throttlerName}:${key}`}, ${Math.ceil(ttl)}::int, ${limit}::int, ${Math.ceil(blockDuration)}::int)`;
    if (!row) throw new Error('rate_limit_hit returned no row');
    return {
      totalHits: row.total_hits,
      timeToExpire: row.seconds_to_expire,
      isBlocked: row.is_blocked,
      timeToBlockExpire: row.seconds_to_block_expire,
    };
  }

  private async purgeExpired(): Promise<void> {
    try {
      await this.db.nonTenant.$queryRaw`SELECT app.rate_limit_purge()`;
    } catch (error) {
      this.logger.warn(`Rate-limit purge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
