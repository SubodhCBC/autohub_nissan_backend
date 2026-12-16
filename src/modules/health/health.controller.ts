import { Controller, Get, Logger, ServiceUnavailableException, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseService } from '../../database/database.service.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import { ApiOk } from '../../common/openapi/api-responses.js';
import { healthResponseSchema } from '../../common/openapi/response-schemas.js';

const READINESS_TIMEOUT_MS = 2_000;

/**
 * Container Apps probes. Served outside the /api prefix and never rate limited.
 * Responses never include versions, hosts or error details (a failing probe
 * must not leak internal addresses); the reason is logged server-side instead.
 */
@ApiTags('health')
@Public()
@SkipThrottle()
@Controller({ version: VERSION_NEUTRAL })
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: BlobStorageService,
  ) {}

  /** Liveness: the process is up. No dependencies — a restart never fixes a database. */
  @Get('health')
  @ApiOk(healthResponseSchema, 'The process is up')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: 503 while either the database pool or Blob Storage is unreachable. */
  @Get('ready')
  @ApiOk(healthResponseSchema, 'Database and Blob Storage reachable; 503 otherwise')
  async ready() {
    try {
      await Promise.all([
        withTimeout('database', this.db.nonTenant.$queryRaw`SELECT 1`),
        withTimeout('blob storage', this.storage.ping()),
      ]);
      return { status: 'ok' };
    } catch (error) {
      this.logger.error(`Readiness check failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
  }
}

function withTimeout(dependency: string, check: Promise<unknown>): Promise<unknown> {
  return Promise.race([
    check.catch((error: unknown) => {
      throw new Error(`${dependency}: ${error instanceof Error ? error.message : String(error)}`);
    }),
    delay(READINESS_TIMEOUT_MS).then(() => Promise.reject(new Error(`${dependency} check timed out`))),
  ]);
}
