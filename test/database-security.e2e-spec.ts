import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

if (existsSync('.env')) process.loadEnvFile('.env');

/**
 * The database is the last line of defence: these tests connect AS THE
 * APPLICATION ROLE, the way an attacker with SQL injection (or a buggy query)
 * would, and prove that RLS and grants hold without any help from the API.
 */
describe('Database security baseline (e2e)', () => {
  const app = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 2 });
  const auth = new pg.Pool({ connectionString: process.env['AUTH_DATABASE_URL'], max: 2 });
  const owner = new pg.Pool({ connectionString: process.env['MIGRATION_DATABASE_URL'], max: 2 });

  /** Runs `sql` as the app role inside a transaction with the given RLS context. */
  function asApp<T extends pg.QueryResultRow>(
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<T>> {
    return inContext<T>(app, context, sql, params);
  }

  /** Same, as the auth role (the only role whose SYSTEM scope is honoured). */
  function asAuth<T extends pg.QueryResultRow>(
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<T>> {
    return inContext<T>(auth, context, sql, params);
  }

  async function inContext<T extends pg.QueryResultRow>(
    pool: pg.Pool,
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.role', $1, true), set_config('app.user_id', $2, true), set_config('app.dealer_id', $3, true)`,
        [context.role ?? '', context.userId ?? '', context.dealerId ?? ''],
      );
      return await client.query<T>(sql, params);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  let dealerA: string;
  let dealerB: string;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    [dealerA, dealerB, userA, userB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const dealer of [dealerA, dealerB]) {
      await owner.query(
        `INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, 'RLS Test', 'APPROVED', now())`,
        [dealer, `R-${dealer.slice(0, 8)}`],
      );
    }
    for (const [id, dealer] of [[userA, dealerA], [userB, dealerB]] as const) {
      await owner.query(
        `INSERT INTO users (id, email, full_name, role, status, dealer_id, updated_at)
         VALUES ($1, $2, 'RLS Test', 'DEALER_USER', 'ACTIVE', $3, now())`,
        [id, `rls.${id.slice(0, 8)}@test.autohub.local`, dealer],
      );
    }
  });

  afterAll(async () => {
    await app.end();
    await auth.end();
    await owner.end();
  });

  it('runs as a role that is not a superuser, cannot bypass RLS and owns no tables', async () => {
    const { rows } = await app.query(`
      SELECT r.rolsuper, r.rolbypassrls,
             (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user) AS owned
        FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, owned: 0 });
  });

  it('has RLS enabled AND forced on every table that holds tenant data', async () => {
    const { rows } = await owner.query<{ relname: string }>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname NOT IN ('_prisma_migrations', 'rate_limit_buckets')
         AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it('fails closed: with no context set, the app role sees no rows at all', async () => {
    for (const table of ['dealers', 'users', 'sessions', 'audit_logs', 'stored_files']) {
      const { rows } = await asApp<{ n: number }>({}, `SELECT count(*)::int AS n FROM "${table}"`);
      expect({ table, n: rows[0]!.n }).toEqual({ table, n: 0 });
    }
  });

  it('isolates dealerships: a dealer user sees only themselves', async () => {
    const { rows } = await asApp<{ id: string }>(
      { role: 'DEALER_USER', userId: userA, dealerId: dealerA },
      `SELECT id FROM users WHERE id = ANY($1::uuid[])`,
      [[userA, userB]],
    );
    expect(rows.map((r) => r.id)).toEqual([userA]);
  });

  it('gives the app role no access at all to credential tables', async () => {
    for (const table of ['mfa_factors', 'mfa_recovery_codes', 'refresh_tokens', 'auth_challenges']) {
      await expect(asApp({ role: 'AUTOHUB_ADMIN', userId: randomUUID() }, `SELECT 1 FROM "${table}"`)).rejects.toThrow(/permission denied/);
    }
  });

  it('never lets the app role read password hashes, even as staff', async () => {
    await expect(asApp({ role: 'AUTOHUB_ADMIN', userId: randomUUID() }, 'SELECT password_hash FROM users')).rejects.toThrow(/permission denied/);
    await expect(asApp({ role: 'AUTOHUB_ADMIN', userId: randomUUID() }, 'SELECT * FROM users')).rejects.toThrow(/permission denied/);
    const { rows } = await asApp<{ id: string }>({ role: 'AUTOHUB_ADMIN', userId: randomUUID() }, 'SELECT id, email FROM users WHERE id = $1', [userA]);
    expect(rows.map((r) => r.id)).toEqual([userA]);
  });

  it('ignores a SYSTEM scope claimed by the app role (SQL injection cannot become SYSTEM)', async () => {
    const { rows } = await asApp<{ n: number }>({ role: 'SYSTEM' }, 'SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
    expect(rows[0]!.n).toBe(0);
    const outbox = await asApp<{ n: number }>({ role: 'SYSTEM' }, `SELECT app.is_system() AS n`);
    expect(outbox.rows[0]).toEqual({ n: false });
  });

  it('honours the SYSTEM scope for the auth role only', async () => {
    const { rows } = await asAuth<{ n: number }>({ role: 'SYSTEM' }, 'SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
    expect(rows[0]!.n).toBe(2);
    const noScope = await asAuth<{ n: number }>({}, 'SELECT count(*)::int AS n FROM mfa_factors');
    expect(noScope.rows[0]!.n).toBe(0); // still fail-closed without a scope
  });

  it('lets any scoped context queue mail but only the SYSTEM worker read it', async () => {
    const id = randomUUID();
    await expect(asApp({ role: 'DEALER_USER', userId: userA, dealerId: dealerA }, `INSERT INTO mail_outbox (id, payload_ciphertext) VALUES ($1, 'x')`, [id])).resolves.toMatchObject({ rowCount: 1 });
    await expect(asApp({ role: 'SYSTEM' }, 'SELECT 1 FROM mail_outbox')).rejects.toThrow(/permission denied/);
    await expect(asApp({}, `INSERT INTO mail_outbox (id, payload_ciphertext) VALUES ($1, 'x')`, [randomUUID()])).rejects.toThrow(/row-level security/);
  });

  it('exposes the session lookup used by the guard to the auth role only', async () => {
    await expect(app.query('SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), randomUUID()])).rejects.toThrow(/permission denied/);
    await expect(auth.query('SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), randomUUID()])).resolves.toMatchObject({ rowCount: 0 });
  });

  it('gives the session lookup the SYSTEM scope only for its own duration', async () => {
    const client = await auth.connect();
    try {
      for (const callerScope of ['DEALER_USER', '']) {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.role', $1, true)`, [callerScope]);
        await client.query('SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), userA]);
        const { rows } = await client.query<{ scope: string }>(`SELECT coalesce(current_setting('app.role', true), '') AS scope`);
        expect(rows[0]!.scope).toBe(callerScope);
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('refuses writes that a non-admin context is not allowed to make', async () => {
    await expect(
      asApp({ role: 'DEALER_ADMIN', userId: userA, dealerId: dealerA }, `UPDATE users SET role = 'AUTOHUB_ADMIN' WHERE id = $1 RETURNING id`, [userA]),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(
      asApp(
        { role: 'DEALER_USER', userId: userA, dealerId: dealerA },
        `INSERT INTO stored_files (id, owner_user_id, dealer_id, status, container, blob_name, original_name, content_type, size_bytes, sha256)
         VALUES ($1, $2, $3, 'CLEAN', 'c', 'b', 'n.pdf', 'application/pdf', 1, $4)`,
        [randomUUID(), userB, dealerB, '0'.repeat(64)],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('makes the audit log append-only — for the app role and even for the owner', async () => {
    await expect(asApp({ role: 'SYSTEM' }, 'DELETE FROM audit_logs')).rejects.toThrow(/permission denied/);
    await expect(asApp({ role: 'SYSTEM' }, `UPDATE audit_logs SET action = 'x'`)).rejects.toThrow(/permission denied/);

    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.role', 'SYSTEM', true)`);
      // The guard is a row trigger: give it a row, so the test holds on an empty database too.
      await client.query(`INSERT INTO audit_logs (id, action, outcome) VALUES ($1, 'test.append_only', 'DENIED')`, [randomUUID()]);
      await expect(client.query('DELETE FROM audit_logs')).rejects.toThrow(/append-only/i);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('gives the app role no access to the migration history or DDL', async () => {
    await expect(app.query('SELECT * FROM _prisma_migrations')).rejects.toThrow(/permission denied/);
    await expect(app.query('CREATE TABLE evil (id int)')).rejects.toThrow(/permission denied/);
  });
});
