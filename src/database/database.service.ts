import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { RequestContext } from '../common/context/request-context.js';
import { AppConfig } from '../config/app-config.js';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';

/** A Prisma client bound to one transaction with a per-request role & RLS scope applied. */
export type Tx = Prisma.TransactionClient;

/** Client for tables WITHOUT row-level security or helper functions that set their own scope. */
export type NonTenantClient = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

type DbRole = 'autohub_app' | 'autohub_auth';

interface RlsScope {
  readonly role: string;
  readonly userId: string | null;
  readonly dealerId: string | null;
}

const SYSTEM_SCOPE: RlsScope = { role: 'SYSTEM', userId: null, dealerId: null };

/**
 * The first connection at startup may wait for a suspended serverless compute
 * (Neon) to resume, which can take several seconds. Prisma's default 2 s
 * `maxWait` then fails boot with P2028.
 */
const STARTUP_TRANSACTION_OPTIONS = { maxWait: 20_000, timeout: 20_000 } as const;

/**
 * The only gateway to PostgreSQL, backed by the single `DATABASE_URL` pool.
 *
 * Inside each transaction, `DatabaseService` drops connection privileges via
 * `SET LOCAL ROLE` and sets per-transaction context (`app.role`, `app.user_id`,
 * `app.dealer_id`), so Row-Level Security and least-privilege grants hold with
 * a single `DATABASE_URL`:
 *   - `asCurrentUser()` — runs as `autohub_app` (tenant RLS enforced, no credential access).
 *   - `asSystem()`      — runs as `autohub_auth` (`SYSTEM` scope, pre-auth, Buy Now lock, workers).
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly client: PrismaClient;

  constructor(config: AppConfig) {
    this.client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: config.database.url, max: config.database.poolMax }),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.client.$connect();
    await this.verifyScopedRoles();
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }

  /**
   * Runs `work` as `autohub_app` with the authenticated caller's RLS scope. `timeoutMs` raises the
   * default 15 s limit for a known large write (e.g. a 2,000-row vehicle list commit).
   */
  asCurrentUser<T>(work: (tx: Tx) => Promise<T>, options?: { readonly timeoutMs?: number }): Promise<T> {
    const principal = RequestContext.principal();
    if (!principal) {
      throw new Error('DatabaseService.asCurrentUser called without an authenticated principal');
    }
    return this.inScope(
      'autohub_app',
      { role: principal.role, userId: principal.userId, dealerId: principal.dealerId },
      work,
      options?.timeoutMs,
    );
  }

  /** Runs `work` as `autohub_auth` with `app.role = 'SYSTEM'` for pre-auth flows, atomic locks, and workers. */
  asSystem<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inScope('autohub_auth', SYSTEM_SCOPE, work);
  }

  /** Direct client access for helper functions that manage their own scope (e.g. `app.session_principal`). */
  get auth(): NonTenantClient {
    return this.client;
  }

  /** Direct client access for non-tenant tables (e.g. `rate_limit_buckets`) and health checks. */
  get nonTenant(): NonTenantClient {
    return this.client;
  }

  private inScope<T>(dbRole: DbRole, scope: RlsScope, work: (tx: Tx) => Promise<T>, timeoutMs = 15_000): Promise<T> {
    return this.client.$transaction(
      async (tx) => {
        if (dbRole === 'autohub_app') {
          await tx.$executeRaw`SET LOCAL ROLE "autohub_app"`;
        } else {
          await tx.$executeRaw`SET LOCAL ROLE "autohub_auth"`;
        }
        await tx.$executeRaw`
          SELECT set_config('app.role', ${scope.role}, true),
                 set_config('app.user_id', ${scope.userId ?? ''}, true),
                 set_config('app.dealer_id', ${scope.dealerId ?? ''}, true)`;
        return work(tx);
      },
      { maxWait: 5_000, timeout: timeoutMs },
    );
  }

  private async verifyScopedRoles(): Promise<void> {
    await this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL ROLE "autohub_app"`;
      const [appCheck] = await tx.$queryRaw<{ role: string; privileged: boolean }[]>`
        SELECT current_user AS role,
               EXISTS (
                 SELECT 1 FROM pg_roles r
                 WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(current_user, r.oid, 'MEMBER')
               ) AS privileged`;
      if (!appCheck || appCheck.privileged) {
        throw new Error(`Scoped role "${appCheck?.role}" must not have superuser or BYPASSRLS privileges`);
      }
      await tx.$executeRaw`SET LOCAL ROLE "autohub_auth"`;
    }, STARTUP_TRANSACTION_OPTIONS);
    this.logger.log('Connected single DATABASE_URL pool with transaction-scoped RLS roles (autohub_app / autohub_auth)');
  }
}
