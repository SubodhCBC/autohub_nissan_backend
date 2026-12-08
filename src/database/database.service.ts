import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { RequestContext } from '../common/context/request-context.js';
import { AppConfig } from '../config/app-config.js';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';

/** A Prisma client bound to one transaction with an RLS scope applied. */
export type Tx = Prisma.TransactionClient;

/** Client for tables WITHOUT row-level security (e.g. rate-limit buckets, health checks). */
export type NonTenantClient = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

/** The database role a pool is expected to log in as. */
type PoolKind = 'app' | 'auth';

interface RlsScope {
  readonly role: string;
  readonly userId: string | null;
  readonly dealerId: string | null;
}

const SYSTEM_SCOPE: RlsScope = { role: 'SYSTEM', userId: null, dealerId: null };

/**
 * The only gateway to PostgreSQL.
 *
 * Two connection pools, two database roles:
 *   - `autohub_app`  (DATABASE_URL)      — every user-scoped request.
 *   - `autohub_auth` (AUTH_DATABASE_URL) — the SYSTEM scope only.
 * The SYSTEM RLS scope is honoured only for members of `autohub_auth`, so SQL
 * injection on a user-scoped query cannot set `app.role = 'SYSTEM'` and read
 * credentials; `autohub_app` has no grants on credential tables at all.
 *
 * Every tenant query runs inside a transaction that first sets
 * `app.role` / `app.user_id` / `app.dealer_id` (transaction-local, so it is
 * safe with connection pooling). The RLS policies read these settings and are
 * fail-closed: a query without a scope sees no rows at all.
 *
 *   - `asCurrentUser()` — the normal path, scoped to the authenticated caller.
 *   - `asSystem()`      — trusted server-side flows with no user yet
 *                         (sign-in, refresh, password reset). Keep it rare.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly client: PrismaClient;
  private readonly authClient: PrismaClient;

  constructor(config: AppConfig) {
    this.client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: config.database.url, max: config.database.poolMax }),
    });
    this.authClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: config.database.authUrl, max: config.database.authPoolMax }),
    });
  }

  async onModuleInit(): Promise<void> {
    await Promise.all([this.client.$connect(), this.authClient.$connect()]);
    await this.assertLeastPrivilegedRole(this.client, 'app');
    await this.assertLeastPrivilegedRole(this.authClient, 'auth');
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.client.$disconnect(), this.authClient.$disconnect()]);
  }

  /** Runs `work` as the authenticated caller; RLS restricts every statement. */
  asCurrentUser<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const principal = RequestContext.principal();
    if (!principal) {
      // A programming error (route not authenticated), never a client error.
      throw new Error('DatabaseService.asCurrentUser called without an authenticated principal');
    }
    return this.inScope(this.client, { role: principal.role, userId: principal.userId, dealerId: principal.dealerId }, work);
  }

  /**
   * Runs `work` with the SYSTEM scope on the `autohub_auth` pool. Only for flows
   * that happen before/around authentication, and for background workers.
   */
  asSystem<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inScope(this.authClient, SYSTEM_SCOPE, work);
  }

  /**
   * Single statements on the `autohub_auth` pool WITHOUT a transaction — for
   * functions that set their own scope (e.g. `app.session_principal`), so the
   * authentication guard costs one round trip.
   */
  get auth(): NonTenantClient {
    return this.authClient;
  }

  /**
   * Direct access for tables that have no tenant data and no RLS.
   * Safe by construction: RLS tables are fail-closed, so this client sees none of their rows.
   */
  get nonTenant(): NonTenantClient {
    return this.client;
  }

  private inScope<T>(client: PrismaClient, scope: RlsScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return client.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          SELECT set_config('app.role', ${scope.role}, true),
                 set_config('app.user_id', ${scope.userId ?? ''}, true),
                 set_config('app.dealer_id', ${scope.dealerId ?? ''}, true)`;
        return work(tx);
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
  }

  /**
   * Refuses to run with a role that could silently bypass row-level security:
   * a superuser, a role with BYPASSRLS (directly or inherited), or a table owner.
   * The app pool must also NOT be able to use the SYSTEM scope, and the auth
   * pool must be able to.
   */
  private async assertLeastPrivilegedRole(client: PrismaClient, kind: PoolKind): Promise<void> {
    const [check] = await client.$queryRaw<
      { role_name: string; privileged: boolean; owned_tables: number; is_auth_member: boolean }[]
    >`
      SELECT current_user AS role_name,
             EXISTS (
               SELECT 1 FROM pg_roles r
               WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(current_user, r.oid, 'MEMBER')
             ) AS privileged,
             (SELECT count(*)::int FROM pg_tables
               WHERE schemaname = 'public' AND tableowner = current_user) AS owned_tables,
             coalesce(pg_has_role(current_user, 'autohub_auth', 'MEMBER'), false) AS is_auth_member`;

    const variable = kind === 'app' ? 'DATABASE_URL' : 'AUTH_DATABASE_URL';
    const expectedRole = kind === 'app' ? 'autohub_app' : 'autohub_auth';
    if (!check || check.privileged || check.owned_tables > 0) {
      throw new Error(
        `Database role "${check?.role_name}" is too privileged for the application ` +
          `(superuser, BYPASSRLS or table owner). Connect ${variable} as the \`${expectedRole}\` role.`,
      );
    }
    if (check.is_auth_member !== (kind === 'auth')) {
      throw new Error(
        kind === 'app'
          ? `Database role "${check.role_name}" can use the SYSTEM scope. Connect DATABASE_URL as \`autohub_app\`.`
          : `Database role "${check.role_name}" is not a member of autohub_auth. Connect AUTH_DATABASE_URL as \`autohub_auth\`.`,
      );
    }
    this.logger.log(`Connected ${kind} pool to PostgreSQL as least-privileged role "${check.role_name}"`);
  }
}
