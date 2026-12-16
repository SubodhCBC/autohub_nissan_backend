import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';

const SWEEP_INTERVAL_MS = 30_000;
const BATCH_LIMIT = 100;
export const EXPIRY_LOCK_KEY = 4_242_002;

/**
 * Automatically withdraws unsold `AVAILABLE` listings once their 72-hour Buy Now
 * window expires. Advisory-locked so only one replica processes each sweep.
 */
@Injectable()
export class VehicleExpiryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(VehicleExpiryWorker.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweepSafely(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  sweepExpired(): Promise<number> {
    return this.db.asSystem(async (tx) => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(${EXPIRY_LOCK_KEY}) AS acquired`;
      if (!lock?.acquired) return 0;

      const now = new Date();
      const expired = await tx.vehicle.findMany({
        where: { status: 'AVAILABLE', listingExpiresAt: { lte: now } },
        take: BATCH_LIMIT,
        select: { id: true, stockId: true, year: true, model: true, publishedAt: true, listingExpiresAt: true },
      });
      if (expired.length === 0) return 0;

      for (const vehicle of expired) {
        const hours =
          vehicle.publishedAt && vehicle.listingExpiresAt
            ? Math.round((vehicle.listingExpiresAt.getTime() - vehicle.publishedAt.getTime()) / 3_600_000)
            : 72;

        const { count } = await tx.vehicle.updateMany({
          where: { id: vehicle.id, status: 'AVAILABLE' },
          data: {
            status: 'WITHDRAWN',
            withdrawnAutomatic: true,
            withdrawalReason: `Not bought within the ${hours}-hour Buy Now listing.`,
            withdrawnAt: now,
            withdrawnBy: 'System',
          },
        });
        if (count !== 1) continue;

        await this.audit.record(tx, {
          action: AuditAction.VehicleAutoWithdrawn,
          outcome: 'SUCCESS',
          actor: null,
          target: { type: 'vehicle', id: vehicle.id },
          metadata: {
            stockId: vehicle.stockId,
            listingExpiresAt: vehicle.listingExpiresAt?.toISOString() ?? null,
          },
        });

        await tx.notification.create({
          data: {
            id: randomUUID(),
            type: 'LISTING_EXPIRED',
            title: 'Listing ended — auto-withdrawn',
            description: `${vehicle.year} ${vehicle.model} (${vehicle.stockId}) was not bought within the listing window and has been withdrawn.`,
            targetRole: 'AUTOHUB_ADMIN',
            linkUrl: `/admin/vehicles/${vehicle.id}`,
          },
        });
      }

      return expired.length;
    });
  }

  private async sweepSafely(): Promise<void> {
    try {
      const count = await this.sweepExpired();
      if (count > 0) this.logger.log({ message: 'Auto-withdrew expired vehicle listings', count });
    } catch (error) {
      this.logger.warn(`Vehicle expiry sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
