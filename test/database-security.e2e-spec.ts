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
  const owner = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 4 });

  /** Runs `sql` as `autohub_app` inside a transaction with the given RLS context. */
  function asApp<T extends pg.QueryResultRow>(
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<T>> {
    return inContext<T>('autohub_app', context, sql, params);
  }

  /** Same, as `autohub_auth` (the role whose SYSTEM scope is honoured). */
  function asAuth<T extends pg.QueryResultRow>(
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<T>> {
    return inContext<T>('autohub_auth', context, sql, params);
  }

  function asRoleQuery<T extends pg.QueryResultRow>(
    dbRole: 'autohub_app' | 'autohub_auth',
    sql: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<T>> {
    return inContext<T>(dbRole, {}, sql, params);
  }

  async function inContext<T extends pg.QueryResultRow>(
    dbRole: 'autohub_app' | 'autohub_auth',
    context: { role?: string; userId?: string; dealerId?: string },
    sql: string,
    params: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${dbRole}`);
      await client.query(
        `SELECT set_config('app.role', $1, true), set_config('app.user_id', $2, true), set_config('app.dealer_id', $3, true)`,
        [context.role ?? '', context.userId ?? '', context.dealerId ?? ''],
      );
      return await client.query<T>(sql, params);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  let dealerA: string;
  let dealerB: string;
  let userA: string;
  let userB: string;
  let adminStaff: string;
  let vehicleDraft: string;
  let vehicleAvailable: string;
  let vehicleWithdrawn: string;
  let vehicleSoldA: string;
  let purchaseA: string;
  let purchaseDocFileA: string;

  beforeAll(async () => {
    [dealerA, dealerB, userA, userB, adminStaff] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const dealer of [dealerA, dealerB]) {
      await owner.query(
        `INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, 'RLS Test', 'APPROVED', now())`,
        [dealer, `R-${dealer.slice(0, 8)}`],
      );
    }
    for (const [id, dealer] of [
      [userA, dealerA],
      [userB, dealerB],
    ] as const) {
      await owner.query(
        `INSERT INTO users (id, email, full_name, role, status, dealer_id, updated_at)
         VALUES ($1, $2, 'RLS Test', 'DEALER', 'ACTIVE', $3, now())`,
        [id, `rls.${id.slice(0, 8)}@test.autohub.local`, dealer],
      );
    }
    await owner.query(
      `INSERT INTO users (id, email, full_name, role, status, dealer_id, updated_at)
       VALUES ($1, $2, 'RLS Staff', 'AUTOHUB_ADMIN', 'ACTIVE', NULL, now())`,
      [adminStaff, `rls.staff.${adminStaff.slice(0, 8)}@test.autohub.local`],
    );

    [vehicleDraft, vehicleAvailable, vehicleWithdrawn, vehicleSoldA] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const insertVehicle = async (id: string, status: string, soldTo: string | null) => {
      const code = id.slice(0, 8);
      await owner.query(
        `INSERT INTO vehicles (
           id, stock_id, vin_chassis, model, grade, year, odometer_km, transmission,
           color, fuel_type, drive_type, engine_cc, auction_grade, interior_grade,
           exterior_grade, location, japan_location, car_cost_jpy, status, sold_to_dealer_id, updated_at
         ) VALUES (
           $1, $2, $3, 'Note e-Power', 'X', 2023, 12000, 'e-Power Drive',
           'White', 'e-Power', '2WD', 1200, '4.5', 'A', 'B', 'Yokohama Yard', 'Yokohama', 1500000, $4, $5, now()
         )`,
        [id, `STK-${code}`, `E13-${code}`, status, soldTo],
      );
    };
    await insertVehicle(vehicleDraft, 'DRAFT', null);
    await insertVehicle(vehicleAvailable, 'AVAILABLE', null);
    await insertVehicle(vehicleWithdrawn, 'WITHDRAWN', null);
    await insertVehicle(vehicleSoldA, 'SOLD', dealerA);

    purchaseA = randomUUID();
    await owner.query(
      `INSERT INTO purchases (
         id, purchase_number, vehicle_id, dealer_id, purchased_by_user_id,
         price_snapshot, component_c, fulfilment, delivery_address, terms_version, updated_at
       ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, '{}'::jsonb, 'SELF_COLLECTION', 'Auckland Compliance', 'v1.1', now())`,
      [purchaseA, `PUR-NZ-RLS-${purchaseA.slice(0, 8)}`, vehicleSoldA, dealerA, userA],
    );

    purchaseDocFileA = randomUUID();
    await owner.query(
      `INSERT INTO stored_files (id, owner_user_id, dealer_id, status, container, blob_name, original_name, content_type, size_bytes, sha256)
       VALUES ($1, $2, NULL, 'CLEAN', 'clean', $3, 'invoice.pdf', 'application/pdf', 128, $4)`,
      [purchaseDocFileA, adminStaff, `rls/${purchaseDocFileA}.pdf`, 'a'.repeat(64)],
    );
    await owner.query(
      `INSERT INTO purchase_documents (id, purchase_id, stored_file_id, name, doc_type, uploaded_by_user_id, uploaded_by_name)
       VALUES ($1, $2, $3, 'invoice.pdf', 'INVOICE_A_B', $4, 'RLS Staff')`,
      [randomUUID(), purchaseA, purchaseDocFileA, adminStaff],
    );
  });

  afterAll(async () => {
    await owner.end();
  });

  it('keeps autohub_app non-superuser without BYPASSRLS and owning no tables', async () => {
    const { rows } = await asRoleQuery('autohub_app', `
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
    for (const table of [
      'dealers',
      'users',
      'sessions',
      'audit_logs',
      'stored_files',
      'programme_settings',
      'vehicles',
      'vehicle_images',
      'vehicle_charges',
      'vehicle_documents',
      'purchases',
      'purchase_status_steps',
      'purchase_documents',
      'notifications',
      'notification_reads',
      'vehicle_photo_queue_entries',
      'vehicle_photo_queue_files',
      'vehicle_photo_upload_logs',
      'vehicle_photo_upload_log_items',
      'vehicle_import_batches',
      'vehicle_import_issues',
      'vehicle_import_translations',
      'vehicle_import_column_synonyms',
      'idempotency_keys',
      'stored_file_releases',
      'file_upload_intents',
      'dealer_user_restrictions',
    ]) {
      const { rows } = await asApp<{ n: number }>({}, `SELECT count(*)::int AS n FROM "${table}"`);
      expect({ table, n: rows[0]!.n }).toEqual({ table, n: 0 });
    }
  });

  it('isolates dealerships: a dealer sees only itself', async () => {
    const { rows } = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userA, dealerId: dealerA },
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
    await expect(asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, `INSERT INTO mail_outbox (id, payload_ciphertext) VALUES ($1, 'x')`, [id])).resolves.toMatchObject({ rowCount: 1 });
    await expect(asApp({ role: 'SYSTEM' }, 'SELECT 1 FROM mail_outbox')).rejects.toThrow(/permission denied/);
    await expect(asApp({}, `INSERT INTO mail_outbox (id, payload_ciphertext) VALUES ($1, 'x')`, [randomUUID()])).rejects.toThrow(/row-level security/);
  });

  it('exposes the session lookup used by the guard to the auth role only', async () => {
    await expect(asRoleQuery('autohub_app', 'SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), randomUUID()])).rejects.toThrow(/permission denied/);
    await expect(asRoleQuery('autohub_auth', 'SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), randomUUID()])).resolves.toMatchObject({ rowCount: 0 });
  });

  it('gives the session lookup the SYSTEM scope only for its own duration', async () => {
    const client = await owner.connect();
    try {
      for (const callerScope of ['DEALER', '']) {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE autohub_auth');
        await client.query(`SELECT set_config('app.role', $1, true)`, [callerScope]);
        await client.query('SELECT * FROM app.session_principal($1, $2, 60000)', [randomUUID(), userA]);
        const { rows } = await client.query<{ scope: string }>(`SELECT coalesce(current_setting('app.role', true), '') AS scope`);
        expect(rows[0]!.scope).toBe(callerScope);
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('refuses writes that a non-admin context is not allowed to make', async () => {
    await expect(
      asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, `UPDATE users SET role = 'AUTOHUB_ADMIN' WHERE id = $1 RETURNING id`, [userA]),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `INSERT INTO stored_files (id, owner_user_id, dealer_id, status, container, blob_name, original_name, content_type, size_bytes, sha256)
         VALUES ($1, $2, $3, 'CLEAN', 'c', 'b', 'n.pdf', 'application/pdf', 1, $4)`,
        [randomUUID(), userB, dealerB, '0'.repeat(64)],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('enforces vehicle and purchase tenant isolation across roles', async () => {
    const ids = [vehicleDraft, vehicleAvailable, vehicleWithdrawn, vehicleSoldA];

    const dealerBVehicles = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userB, dealerId: dealerB },
      'SELECT id FROM vehicles WHERE id = ANY($1::uuid[])',
      [ids],
    );
    expect(dealerBVehicles.rows.map((r) => r.id)).toEqual([vehicleAvailable]);

    const dealerAVehicles = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userA, dealerId: dealerA },
      'SELECT id FROM vehicles WHERE id = ANY($1::uuid[])',
      [ids],
    );
    expect(dealerAVehicles.rows.map((r) => r.id).sort()).toEqual([vehicleAvailable, vehicleSoldA].sort());

    const heiwaVehicles = await asApp<{ id: string }>(
      { role: 'HEIWA_AUTO', userId: randomUUID() },
      'SELECT id FROM vehicles WHERE id = ANY($1::uuid[])',
      [ids],
    );
    expect(heiwaVehicles.rows.map((r) => r.id)).toEqual([vehicleSoldA]);

    const adminVehicles = await asApp<{ id: string }>(
      { role: 'AUTOHUB_ADMIN', userId: adminStaff },
      'SELECT id FROM vehicles WHERE id = ANY($1::uuid[])',
      [ids],
    );
    expect(adminVehicles.rows).toHaveLength(4);

    // Cross-tenant purchases and their linked invoice files stay hidden from dealerB, visible to dealerA and Heiwa.
    const dealerBPurchases = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userB, dealerId: dealerB },
      'SELECT id FROM purchases WHERE id = $1',
      [purchaseA],
    );
    expect(dealerBPurchases.rows).toEqual([]);

    const dealerBFile = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userB, dealerId: dealerB },
      'SELECT id FROM stored_files WHERE id = $1',
      [purchaseDocFileA],
    );
    expect(dealerBFile.rows).toEqual([]);

    const dealerAFile = await asApp<{ id: string }>(
      { role: 'DEALER', userId: userA, dealerId: dealerA },
      'SELECT id FROM stored_files WHERE id = $1',
      [purchaseDocFileA],
    );
    expect(dealerAFile.rows.map((r) => r.id)).toEqual([purchaseDocFileA]);

    const heiwaFile = await asApp<{ id: string }>(
      { role: 'HEIWA_AUTO', userId: randomUUID() },
      'SELECT id FROM stored_files WHERE id = $1',
      [purchaseDocFileA],
    );
    expect(heiwaFile.rows.map((r) => r.id)).toEqual([purchaseDocFileA]);

    // Dealers cannot mutate vehicles or purchases directly.
    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `UPDATE vehicles SET status = 'SOLD' WHERE id = $1 RETURNING id`,
        [vehicleAvailable],
      ),
    ).resolves.toMatchObject({ rowCount: 0 });

    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `INSERT INTO purchases (id, purchase_number, vehicle_id, dealer_id, purchased_by_user_id, price_snapshot, component_c, fulfilment, delivery_address, terms_version, updated_at)
         VALUES ($1, 'PUR-EVIL', $2, $3, $4, '{}'::jsonb, '{}'::jsonb, 'SELF_COLLECTION', 'x', 'v1', now())`,
        [randomUUID(), vehicleAvailable, dealerA, userA],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('keeps dealers out of user management and protected dealership fields', async () => {
    const dealerCtx = { role: 'DEALER', userId: userA, dealerId: dealerA };

    // Dealers no longer create, change or delete accounts, not even in their own dealership.
    await expect(
      asApp(
        dealerCtx,
        `INSERT INTO users (id, email, full_name, role, status, dealer_id, failed_login_count, created_at, updated_at)
         VALUES ($1, $2, 'Invited', 'DEALER', 'PENDING_ACTIVATION', $3, 0, now(), now())`,
        [randomUUID(), `invited.${randomUUID().slice(0, 8)}@test.autohub.local`, dealerA],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(asApp(dealerCtx, 'DELETE FROM users WHERE id = $1', [userA])).resolves.toMatchObject({ rowCount: 0 });

    // An approved dealer changes its contact details only: never its centre, approvals or purchase stop.
    for (const change of [
      `compliance_centre_id = 'WLG'`,
      `nfs_approved_at = now(), nfs_approved_by_name = 'Me'`,
      `purchasing_stopped_at = now(), purchasing_stopped_by_name = 'Me'`,
    ]) {
      await expect(asApp(dealerCtx, `UPDATE dealers SET ${change} WHERE id = $1`, [dealerA])).rejects.toThrow(
        /protected dealership fields/i,
      );
    }
    await expect(
      asApp(dealerCtx, `UPDATE dealers SET status = 'SUSPENDED' WHERE id = $1`, [dealerA]),
    ).rejects.toThrow(/primary contact fields only/i);
    await expect(
      asApp(dealerCtx, `UPDATE dealers SET primary_contact_phone = '+64 9 555 0100' WHERE id = $1`, [dealerA]),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it('lets a dealer awaiting approval browse live stock, but not a rejected or suspended one', async () => {
    const ids = [vehicleDraft, vehicleAvailable, vehicleWithdrawn, vehicleSoldA];
    for (const [status, visible] of [
      ['PENDING_APPROVAL', [vehicleAvailable]],
      ['RETURNED_FOR_INFO', [vehicleAvailable]],
      ['REJECTED', []],
      ['SUSPENDED', []],
    ] as const) {
      const dealerId = randomUUID();
      await owner.query(
        `INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, 'RLS Browse', $3, now())`,
        [dealerId, `B-${dealerId.slice(0, 8)}`, status],
      );
      const { rows } = await asApp<{ id: string }>(
        { role: 'DEALER', userId: randomUUID(), dealerId },
        'SELECT id FROM vehicles WHERE id = ANY($1::uuid[])',
        [ids],
      );
      expect({ status, ids: rows.map((r) => r.id) }).toEqual({ status, ids: visible });
    }
  });

  it('lets Nissan staff manage dealerships, but never their identity or the other organisation\'s approval', async () => {
    const pendingId = randomUUID();
    await owner.query(
      `INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, 'RLS Nissan', 'PENDING_APPROVAL', now())`,
      [pendingId, `N-${pendingId.slice(0, 8)}`],
    );
    const nfsCtx = { role: 'NISSAN_FINANCIAL_SERVICES', userId: randomUUID() };
    const nnzCtx = { role: 'NISSAN_NZ', userId: randomUUID() };

    // They read every dealership, and nothing about vehicles, purchases or files.
    const seen = await asApp<{ id: string }>(nfsCtx, 'SELECT id FROM dealers WHERE id = ANY($1::uuid[])', [[pendingId, dealerA]]);
    expect(seen.rows.map((r) => r.id).sort()).toEqual([pendingId, dealerA].sort());
    for (const table of ['vehicles', 'purchases', 'stored_files']) {
      const { rows } = await asApp<{ n: number }>(nfsCtx, `SELECT count(*)::int AS n FROM "${table}"`);
      expect({ table, n: rows[0]!.n }).toEqual({ table, n: 0 });
    }

    // Of the audit log, only dealer events; of users, dealer users and whoever acted on a dealership.
    const auditDealer = randomUUID();
    const auditOther = randomUUID();
    const actor = randomUUID();
    await owner.query(
      `INSERT INTO users (id, email, full_name, role, status, updated_at) VALUES ($1, $2, 'RLS Actor', 'AUTOHUB_ADMIN', 'ACTIVE', now())`,
      [actor, `rls.actor.${actor.slice(0, 8)}@test.autohub.local`],
    );
    await owner.query(
      `INSERT INTO audit_logs (id, action, outcome, actor_user_id, target_type, target_id) VALUES
         ($1, 'dealers.updated', 'SUCCESS', $3, 'dealer', $4),
         ($2, 'auth.login.succeeded', 'SUCCESS', $5::uuid, 'user', $5::text)`,
      [auditDealer, auditOther, actor, pendingId, adminStaff],
    );
    const audit = await asApp<{ id: string }>(nnzCtx, 'SELECT id FROM audit_logs WHERE id = ANY($1::uuid[])', [[auditDealer, auditOther]]);
    expect(audit.rows.map((r) => r.id)).toEqual([auditDealer]);
    const people = await asApp<{ id: string }>(nnzCtx, 'SELECT id FROM users WHERE id = ANY($1::uuid[])', [[userA, actor, adminStaff]]);
    expect(people.rows.map((r) => r.id).sort()).toEqual([userA, actor].sort());

    await expect(
      asApp(nfsCtx, `UPDATE dealers SET nfs_approved_at = now(), nfs_approved_by_name = 'NFS' WHERE id = $1`, [pendingId]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      asApp(nfsCtx, `UPDATE dealers SET nnz_approved_at = now(), nnz_approved_by_name = 'Forged' WHERE id = $1`, [pendingId]),
    ).rejects.toThrow(/Only Nissan New Zealand/);
    await expect(
      asApp(nnzCtx, `UPDATE dealers SET nfs_approved_at = now(), nfs_approved_by_name = 'Forged' WHERE id = $1`, [pendingId]),
    ).rejects.toThrow(/Only Nissan Financial Services/);

    // Stop and suspension, under their own organisation only.
    await expect(
      asApp(
        nnzCtx,
        `UPDATE dealers SET purchasing_stopped_at = now(), purchasing_stopped_by_name = 'NNZ', purchasing_stopped_by_role = 'NISSAN_NZ' WHERE id = $1`,
        [dealerA],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      asApp(
        nnzCtx,
        `UPDATE dealers SET purchasing_stopped_at = now(), purchasing_stopped_by_name = 'NNZ', purchasing_stopped_by_role = 'NISSAN_FINANCIAL_SERVICES' WHERE id = $1`,
        [dealerA],
      ),
    ).rejects.toThrow(/under your own organisation/);
    await expect(
      asApp(
        nfsCtx,
        `UPDATE dealers SET status = 'SUSPENDED', suspended_at = now(), suspended_by_name = 'NFS', suspended_by_role = 'NISSAN_FINANCIAL_SERVICES', suspension_reason = 'x' WHERE id = $1`,
        [dealerA],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      asApp(
        nfsCtx,
        `UPDATE dealers SET status = 'SUSPENDED', suspended_at = now(), suspended_by_name = 'NFS', suspended_by_role = 'NISSAN_NZ', suspension_reason = 'x' WHERE id = $1`,
        [dealerA],
      ),
    ).rejects.toThrow(/under your own organisation/);

    // Details and compliance centre, but never the dealership's identity; never users.
    await expect(
      asApp(nnzCtx, `UPDATE dealers SET address = 'Elsewhere', compliance_centre_id = 'AKL', cvs_option = 'OWN_ACCOUNT' WHERE id = $1`, [dealerA]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(asApp(nnzCtx, `UPDATE dealers SET legal_name = 'Renamed' WHERE id = $1`, [dealerA])).rejects.toThrow(
      /protected dealership fields/i,
    );
    await expect(
      asApp(nnzCtx, `UPDATE users SET role = 'AUTOHUB_ADMIN' WHERE id = $1`, [userA]),
    ).resolves.toMatchObject({ rowCount: 0 });

    // They notify a dealership (or one of its users), AutoHub and each other; nobody else.
    const insertNotice = (ctx: typeof nnzCtx, targetRole: string, dealerId: string | null, userId: string | null = null) =>
      asApp(
        ctx,
        `INSERT INTO notifications (id, type, title, description, target_role, dealer_id, user_id, link_url)
         VALUES (gen_random_uuid(), 'DEALER_PURCHASING_STOPPED', 't', 'd', $1::"UserRole", $2, $3, '/x')`,
        [targetRole, dealerId, userId],
      );
    await expect(insertNotice(nnzCtx, 'DEALER', dealerA)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertNotice(nnzCtx, 'DEALER', dealerA, userA)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertNotice(nnzCtx, 'AUTOHUB_ADMIN', null)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertNotice(nnzCtx, 'NISSAN_FINANCIAL_SERVICES', null)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertNotice(nnzCtx, 'HEIWA_AUTO', null)).rejects.toThrow(/row-level security/);
    await expect(insertNotice(nnzCtx, 'DEALER', null)).rejects.toThrow(/row-level security/);
    await expect(insertNotice(nnzCtx, 'AUTOHUB_ADMIN', null, adminStaff)).rejects.toThrow(/row-level security/);

    // The checks keep an approval, a stop or a suspension recorded together with who gave it.
    await expect(
      owner.query(`UPDATE dealers SET nfs_approved_at = now(), nfs_approved_by_name = NULL WHERE id = $1`, [pendingId]),
    ).rejects.toThrow(/dealers_nfs_approval_chk/);
    await expect(
      owner.query(`UPDATE dealers SET purchasing_stop_reason = 'x', purchasing_stopped_at = NULL, purchasing_stopped_by_name = NULL WHERE id = $1`, [
        pendingId,
      ]),
    ).rejects.toThrow(/dealers_purchasing_stop_chk/);
    await expect(
      owner.query(`UPDATE dealers SET purchasing_stopped_by_role = 'NISSAN_NZ' WHERE id = $1`, [pendingId]),
    ).rejects.toThrow(/dealers_purchasing_stop_role_chk/);
    await expect(
      owner.query(`UPDATE dealers SET suspended_at = now(), suspended_by_name = 'x', suspension_reason = 'x' WHERE id = $1`, [pendingId]),
    ).rejects.toThrow(/dealers_suspension_chk/);
  });

  it('lets only Nissan staff restrict dealer users, as themselves; a dealer user reads only its own restriction', async () => {
    const nissanUser = randomUUID();
    await owner.query(
      `INSERT INTO users (id, email, full_name, role, status, updated_at) VALUES ($1, $2, 'RLS NFS', 'NISSAN_FINANCIAL_SERVICES', 'ACTIVE', now())`,
      [nissanUser, `rls.nfs.${nissanUser.slice(0, 8)}@test.autohub.local`],
    );
    const nfsCtx = { role: 'NISSAN_FINANCIAL_SERVICES', userId: nissanUser };
    const emailA = `rls.${userA.slice(0, 8)}@test.autohub.local`;
    const insert = (ctx: { role: string; userId?: string; dealerId?: string }, role: string, by: string, email = emailA) =>
      asApp(
        ctx,
        `INSERT INTO dealer_user_restrictions (id, dealer_id, email, user_name, reason, restricted_by_role, restricted_by_user_id, restricted_by_name)
         VALUES (gen_random_uuid(), $1, $2, 'RLS Test', 'Left', $3::"UserRole", $4, 'RLS NFS')`,
        [dealerA, email, role, by],
      );

    await expect(insert(nfsCtx, 'NISSAN_FINANCIAL_SERVICES', nissanUser)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insert(nfsCtx, 'NISSAN_NZ', nissanUser)).rejects.toThrow(/row-level security/);
    await expect(insert(nfsCtx, 'NISSAN_FINANCIAL_SERVICES', adminStaff)).rejects.toThrow(/row-level security/);
    await expect(insert({ role: 'AUTOHUB_ADMIN', userId: adminStaff }, 'NISSAN_FINANCIAL_SERVICES', adminStaff)).rejects.toThrow(
      /row-level security/,
    );
    await expect(
      insert({ role: 'DEALER', userId: userA, dealerId: dealerA }, 'NISSAN_FINANCIAL_SERVICES', userA),
    ).rejects.toThrow(/row-level security/);

    const id = randomUUID();
    await owner.query(
      `INSERT INTO dealer_user_restrictions (id, dealer_id, email, user_name, reason, restricted_by_role, restricted_by_user_id, restricted_by_name)
       VALUES ($1, $2, $3, 'RLS Test', 'Left', 'NISSAN_FINANCIAL_SERVICES', $4, 'RLS NFS')`,
      [id, dealerA, emailA, nissanUser],
    );
    const readers: [string, { role: string; userId?: string; dealerId?: string }, number][] = [
      ['nissan', nfsCtx, 1],
      ['admin', { role: 'AUTOHUB_ADMIN', userId: adminStaff }, 1],
      ['auditor', { role: 'READONLY_AUDITOR', userId: randomUUID() }, 1],
      ['restricted user', { role: 'DEALER', userId: userA, dealerId: dealerA }, 1],
      ['other dealer', { role: 'DEALER', userId: userB, dealerId: dealerB }, 0],
      ['same dealer, forged user', { role: 'DEALER', userId: randomUUID(), dealerId: dealerA }, 0],
      ['heiwa', { role: 'HEIWA_AUTO', userId: randomUUID() }, 0],
    ];
    for (const [who, ctx, n] of readers) {
      const { rowCount } = await asApp(ctx, 'SELECT 1 FROM dealer_user_restrictions WHERE id = $1', [id]);
      expect({ who, n: rowCount }).toEqual({ who, n });
    }
    expect((await asAuth({ role: 'SYSTEM' }, 'SELECT 1 FROM dealer_user_restrictions WHERE id = $1', [id])).rowCount).toBe(1);

    // Lifting is Nissan's alone; nobody edits a restriction in place.
    expect((await asApp({ role: 'AUTOHUB_ADMIN', userId: adminStaff }, 'DELETE FROM dealer_user_restrictions WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, 'DELETE FROM dealer_user_restrictions WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await asApp(nfsCtx, 'DELETE FROM dealer_user_restrictions WHERE id = $1', [id])).rowCount).toBe(1);
    await expect(asApp(nfsCtx, `UPDATE dealer_user_restrictions SET reason = 'x' WHERE id = $1`, [id])).rejects.toThrow(/permission denied/);

    // One restriction per dealership and email, stored lower-case, by a Nissan role.
    await expect(insert(nfsCtx, 'NISSAN_FINANCIAL_SERVICES', nissanUser)).rejects.toThrow(/dealer_user_restrictions_dealer_id_email_key/);
    await expect(insert(nfsCtx, 'NISSAN_FINANCIAL_SERVICES', nissanUser, 'Upper@Test.Local')).rejects.toThrow(
      /dealer_user_restrictions_email_chk/,
    );
    await expect(
      owner.query(
        `INSERT INTO dealer_user_restrictions (id, dealer_id, email, user_name, reason, restricted_by_role, restricted_by_name)
         VALUES (gen_random_uuid(), $1, 'x@test.local', 'X', 'r', 'AUTOHUB_ADMIN', 'X')`,
        [dealerA],
      ),
    ).rejects.toThrow(/dealer_user_restrictions_role_chk/);

    // A notification for one user reaches that user only.
    const noticeId = randomUUID();
    await owner.query(
      `INSERT INTO notifications (id, type, title, description, target_role, dealer_id, user_id, link_url)
       VALUES ($1, 'DEALER_USER_RESTRICTED', 't', 'd', 'DEALER', $2, $3, '/x')`,
      [noticeId, dealerA, userA],
    );
    expect((await asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, 'SELECT 1 FROM notifications WHERE id = $1', [noticeId])).rowCount).toBe(1);
    expect((await asApp({ role: 'DEALER', userId: randomUUID(), dealerId: dealerA }, 'SELECT 1 FROM notifications WHERE id = $1', [noticeId])).rowCount).toBe(0);
  });

  it('allows only DEALER logins to belong to a dealership', async () => {
    await expect(
      owner.query(
        `INSERT INTO users (id, email, full_name, role, status, dealer_id, updated_at)
         VALUES ($1, $2, 'Scoped', 'NISSAN_NZ', 'ACTIVE', $3, now())`,
        [randomUUID(), `scoped.${randomUUID().slice(0, 8)}@test.autohub.local`, dealerA],
      ),
    ).rejects.toThrow(/users_dealer_scope_chk/);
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
    await expect(asRoleQuery('autohub_app', 'SELECT * FROM _prisma_migrations')).rejects.toThrow(/permission denied/);
    await expect(asRoleQuery('autohub_app', 'CREATE TABLE evil (id int)')).rejects.toThrow(/permission denied/);
  });

  it('keeps the saved photo auto-match queue admin-only', async () => {
    const entryId = randomUUID();
    const chassisKey = `RLSQ${entryId.slice(0, 8).toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
    await owner.query(
      `INSERT INTO vehicle_photo_queue_entries (id, chassis_key, display_key, archive_name, saved_by_user_id, updated_at)
       VALUES ($1, $2, $2, 'rls.zip', $3, now())`,
      [entryId, chassisKey, adminStaff],
    );

    const asAdmin = await asApp<{ id: string }>(
      { role: 'AUTOHUB_ADMIN', userId: adminStaff },
      'SELECT id FROM vehicle_photo_queue_entries WHERE id = $1',
      [entryId],
    );
    expect(asAdmin.rows).toHaveLength(1);

    for (const role of ['DEALER', 'HEIWA_AUTO', 'READONLY_AUDITOR']) {
      const ctx = role === 'DEALER' ? { role, userId: userA, dealerId: dealerA } : { role, userId: adminStaff };
      const seen = await asApp(ctx, 'SELECT id FROM vehicle_photo_queue_entries WHERE id = $1', [entryId]);
      expect({ role, rows: seen.rowCount }).toEqual({ role, rows: 0 });
    }

    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `INSERT INTO vehicle_photo_queue_entries (id, chassis_key, display_key, archive_name, saved_by_user_id, updated_at)
         VALUES ($1, 'RLSDEALER', 'RLSDEALER', 'x.zip', $2, now())`,
        [randomUUID(), userA],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('keeps the bulk-image upload log admin-only and append-only', async () => {
    const logId = randomUUID();
    await owner.query(
      `INSERT INTO vehicle_photo_upload_logs (id, started_at, completed_at, uploaded_by_user_id)
       VALUES ($1, now() - interval '1 minute', now(), $2)`,
      [logId, adminStaff],
    );
    await owner.query(
      `INSERT INTO vehicle_photo_upload_log_items (id, log_id, sort_order, file_name, chassis, result, photos, added, ignored)
       VALUES ($1, $2, 0, 'a.zip', 'A1', 'EMPTY', 0, 0, 0)`,
      [randomUUID(), logId],
    );
    const admin = { role: 'AUTOHUB_ADMIN', userId: adminStaff };

    const seen = await asApp(admin, 'SELECT id FROM vehicle_photo_upload_log_items WHERE log_id = $1', [logId]);
    expect(seen.rows).toHaveLength(1);
    for (const role of ['DEALER', 'HEIWA_AUTO', 'READONLY_AUDITOR']) {
      const ctx = role === 'DEALER' ? { role, userId: userA, dealerId: dealerA } : { role, userId: adminStaff };
      const hidden = await asApp(ctx, 'SELECT id FROM vehicle_photo_upload_logs WHERE id = $1', [logId]);
      expect({ role, rows: hidden.rowCount }).toEqual({ role, rows: 0 });
    }

    // History cannot be rewritten, not even by an admin.
    await expect(
      asApp(admin, `UPDATE vehicle_photo_upload_log_items SET added = 99 WHERE log_id = $1`, [logId]),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(admin, 'DELETE FROM vehicle_photo_upload_logs WHERE id = $1', [logId])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `INSERT INTO vehicle_photo_upload_logs (id, started_at, completed_at, uploaded_by_user_id)
         VALUES ($1, now(), now(), $2)`,
        [randomUUID(), userA],
      ),
    ).rejects.toThrow(/row-level security/);
    // A result outside the four outcomes is refused by the table itself.
    await expect(
      owner.query(
        `INSERT INTO vehicle_photo_upload_log_items (id, log_id, sort_order, file_name, chassis, result, photos, added, ignored)
         VALUES ($1, $2, 1, 'b.zip', 'B1', 'DONE', 0, 0, 0)`,
        [randomUUID(), logId],
      ),
    ).rejects.toThrow(/result_chk/);
  });

  it('keeps the vehicle list import tables admin-only: translations add-only, synonyms read-only', async () => {
    const admin = { role: 'AUTOHUB_ADMIN', userId: adminStaff };
    const dealer = { role: 'DEALER', userId: userA, dealerId: dealerA };
    const text = `テスト-${randomUUID()}`;
    // Each asApp call is rolled back: the admin's insert only proves it is allowed.
    await asApp(admin, `INSERT INTO vehicle_import_translations (id, field, source_text, translated_text) VALUES ($1, 'remarks', $2, 'Test')`, [
      randomUUID(),
      text,
    ]);
    await owner.query(`INSERT INTO vehicle_import_translations (id, field, source_text, translated_text) VALUES ($1, 'remarks', $2, 'Test')`, [
      randomUUID(),
      text,
    ]);
    expect((await asApp(admin, 'SELECT 1 FROM vehicle_import_translations WHERE source_text = $1', [text])).rowCount).toBe(1);
    for (const ctx of [dealer, { role: 'READONLY_AUDITOR', userId: adminStaff }]) {
      expect((await asApp(ctx, 'SELECT 1 FROM vehicle_import_translations WHERE source_text = $1', [text])).rowCount).toBe(0);
    }
    await expect(
      asApp(dealer, `INSERT INTO vehicle_import_translations (id, field, source_text, translated_text) VALUES ($1, 'remarks', 'x', 'y')`, [randomUUID()]),
    ).rejects.toThrow(/row-level security/);
    await expect(asApp(admin, `UPDATE vehicle_import_translations SET translated_text = 'x' WHERE source_text = $1`, [text])).rejects.toThrow(
      /permission denied/,
    );
    await expect(asApp(admin, `DELETE FROM vehicle_import_translations WHERE source_text = $1`, [text])).rejects.toThrow(/permission denied/);
    // The table refuses a field outside the translatable ones.
    await expect(
      owner.query(`INSERT INTO vehicle_import_translations (id, field, source_text, translated_text) VALUES ($1, 'vinChassis', 'x', 'y')`, [randomUUID()]),
    ).rejects.toThrow(/field_chk/);

    const synonym = `kanri${randomUUID().slice(0, 8)}`;
    await owner.query(`INSERT INTO vehicle_import_column_synonyms (id, field, synonym) VALUES ($1, 'lotNo', $2)`, [randomUUID(), synonym]);
    expect((await asApp(admin, 'SELECT 1 FROM vehicle_import_column_synonyms WHERE synonym = $1', [synonym])).rowCount).toBe(1);
    expect((await asApp(dealer, 'SELECT 1 FROM vehicle_import_column_synonyms WHERE synonym = $1', [synonym])).rowCount).toBe(0);
    await expect(
      asApp(admin, `INSERT INTO vehicle_import_column_synonyms (id, field, synonym) VALUES ($1, 'lotNo', 'other')`, [randomUUID()]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      owner.query(`INSERT INTO vehicle_import_column_synonyms (id, field, synonym) VALUES ($1, 'lotNo', 'Has Space')`, [randomUUID()]),
    ).rejects.toThrow(/synonym_chk/);
    await owner.query(`DELETE FROM vehicle_import_column_synonyms WHERE synonym = $1`, [synonym]);
    await owner.query(`DELETE FROM vehicle_import_translations WHERE source_text = $1`, [text]);

    // A vehicle list batch has a server-made name and its file name; a folder batch has neither.
    await expect(
      owner.query(`INSERT INTO vehicle_import_batches (id, batch_name, source) VALUES ($1, 'csv_20991231_235959_abcd', 'CSV_UPLOAD')`, [randomUUID()]),
    ).rejects.toThrow(/source_chk/);
    await expect(
      owner.query(`INSERT INTO vehicle_import_batches (id, batch_name, file_name) VALUES ($1, '2099-12-31_B01', 'x.csv')`, [randomUUID()]),
    ).rejects.toThrow(/source_chk/);
  });

  it('keeps NFS shared-drive imports admin-only, with append-only issues', async () => {
    const batchId = randomUUID();
    // Batch names are unique; clear one a failed earlier run may have left behind.
    const batchName = '2099-01-01_B01';
    await owner.query(`DELETE FROM vehicle_import_batches WHERE batch_name = $1`, [batchName]);
    await owner.query(`INSERT INTO vehicle_import_batches (id, batch_name) VALUES ($1, $2)`, [batchId, batchName]);
    await owner.query(
      `INSERT INTO vehicle_import_issues (id, batch_id, sort_order, scope, outcome, line, chassis_number, column_name, message)
       VALUES ($1, $2, 0, 'VEHICLE', 'REJECTED', 2, 'E13-051829', 'body_type', 'must be one of …')`,
      [randomUUID(), batchId],
    );
    const admin = { role: 'AUTOHUB_ADMIN', userId: adminStaff };

    const seen = await asApp(admin, 'SELECT id FROM vehicle_import_issues WHERE batch_id = $1', [batchId]);
    expect(seen.rows).toHaveLength(1);
    for (const role of ['DEALER', 'HEIWA_AUTO', 'READONLY_AUDITOR']) {
      const ctx = role === 'DEALER' ? { role, userId: userA, dealerId: dealerA } : { role, userId: adminStaff };
      const batches = await asApp(ctx, 'SELECT id FROM vehicle_import_batches WHERE id = $1', [batchId]);
      const issues = await asApp(ctx, 'SELECT id FROM vehicle_import_issues WHERE batch_id = $1', [batchId]);
      expect({ role, batches: batches.rowCount, issues: issues.rowCount }).toEqual({ role, batches: 0, issues: 0 });
    }

    // The batch's status and counts move on as it is processed …
    const updated = await asApp(
      admin,
      `UPDATE vehicle_import_batches SET status = 'COMPLETED', completed_at = now(), vehicles_rejected = 1 WHERE id = $1`,
      [batchId],
    );
    expect(updated.rowCount).toBe(1);
    // … but issues cannot be rewritten, and nothing is deleted through the app.
    await expect(
      asApp(admin, `UPDATE vehicle_import_issues SET message = 'x' WHERE batch_id = $1`, [batchId]),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(admin, 'DELETE FROM vehicle_import_batches WHERE id = $1', [batchId])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      asApp(
        { role: 'DEALER', userId: userA, dealerId: dealerA },
        `INSERT INTO vehicle_import_batches (id, batch_name) VALUES ($1, '2099-02-01_B01')`,
        [randomUUID()],
      ),
    ).rejects.toThrow(/row-level security/);

    // The table itself refuses a folder name outside the specification and a finished batch with no end time.
    await expect(
      owner.query(`INSERT INTO vehicle_import_batches (id, batch_name) VALUES ($1, 'incoming-batch')`, [randomUUID()]),
    ).rejects.toThrow(/source_chk/);
    await expect(
      owner.query(`UPDATE vehicle_import_batches SET status = 'COMPLETED' WHERE id = $1`, [batchId]),
    ).rejects.toThrow(/completed_chk/);

    await owner.query(`DELETE FROM vehicle_import_batches WHERE id = $1`, [batchId]);
  });

  it("keeps idempotency keys private to their owner (stored responses are personal data)", async () => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO idempotency_keys (id, scope, owner, key, request_hash, state, expires_at)
       VALUES ($1, 'POST /purchases/buy-now', $2, $3, repeat('a', 64), 'IN_PROGRESS', now() + interval '1 day')`,
      [id, userA, `key-${id}`],
    );
    const mine = await asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, 'SELECT id FROM idempotency_keys WHERE id = $1', [id]);
    expect(mine.rows).toHaveLength(1);
    for (const ctx of [
      { role: 'DEALER', userId: userB, dealerId: dealerB },
      { role: 'AUTOHUB_ADMIN', userId: adminStaff },
    ]) {
      const seen = await asApp(ctx, 'SELECT id FROM idempotency_keys WHERE id = $1', [id]);
      expect({ role: ctx.role, rows: seen.rowCount }).toEqual({ role: ctx.role, rows: 0 });
    }
    await expect(
      asApp(
        { role: 'DEALER', userId: userB, dealerId: dealerB },
        `INSERT INTO idempotency_keys (id, scope, owner, key, request_hash, state, expires_at)
         VALUES ($1, 'POST /x', $2, 'someone-elses-key', repeat('b', 64), 'IN_PROGRESS', now())`,
        [randomUUID(), userA],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('keeps direct-upload intents private to their owner, and lets only completion columns change', async () => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO file_upload_intents (id, owner_user_id, container, blob_name, original_name, declared_content_type, declared_size_bytes, expires_at)
       VALUES ($1, $2, 'quarantine', $3, 'x.jpg', 'image/jpeg', 10, now() + interval '15 minutes')`,
      [id, adminStaff, `rls-intent-${id}`],
    );
    const mine = { role: 'AUTOHUB_ADMIN', userId: adminStaff };
    expect((await asApp(mine, 'SELECT id FROM file_upload_intents WHERE id = $1', [id])).rowCount).toBe(1);
    for (const ctx of [
      { role: 'AUTOHUB_ADMIN', userId: randomUUID() },
      { role: 'READONLY_AUDITOR', userId: randomUUID() },
      { role: 'DEALER', userId: userA, dealerId: dealerA },
    ]) {
      const seen = await asApp(ctx, 'SELECT id FROM file_upload_intents WHERE id = $1', [id]);
      expect({ role: ctx.role, rows: seen.rowCount }).toEqual({ role: ctx.role, rows: 0 });
    }

    // Completing is the only update; the blob an intent points at cannot be changed.
    const done = await asApp(mine, `UPDATE file_upload_intents SET completed_at = now(), outcome = 'STORED' WHERE id = $1`, [id]);
    expect(done.rowCount).toBe(1);
    await expect(asApp(mine, `UPDATE file_upload_intents SET blob_name = 'other' WHERE id = $1`, [id])).rejects.toThrow(/permission denied/);
    // Only the SYSTEM purge deletes.
    expect((await asApp(mine, 'DELETE FROM file_upload_intents WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await asAuth({ role: 'SYSTEM' }, 'DELETE FROM file_upload_intents WHERE id = $1', [id])).rowCount).toBe(1);

    await expect(
      asApp(
        { role: 'AUTOHUB_ADMIN', userId: randomUUID() },
        `INSERT INTO file_upload_intents (id, owner_user_id, container, blob_name, original_name, declared_content_type, declared_size_bytes, expires_at)
         VALUES ($1, $2, 'quarantine', $3, 'x.jpg', 'image/jpeg', 10, now() + interval '15 minutes')`,
        [randomUUID(), adminStaff, `rls-intent-forged-${id}`],
      ),
    ).rejects.toThrow(/row-level security/);
    // An outcome without a completion time (or a rejection without its reason) cannot exist.
    await expect(
      owner.query(`UPDATE file_upload_intents SET outcome = 'REJECTED' WHERE id = $1`, [randomUUID()]).then(() =>
        owner.query(
          `INSERT INTO file_upload_intents (id, owner_user_id, container, blob_name, original_name, declared_content_type, declared_size_bytes, expires_at, outcome)
           VALUES ($1, $2, 'quarantine', $3, 'x.jpg', 'image/jpeg', 10, now() + interval '1 minute', 'REJECTED')`,
          [randomUUID(), adminStaff, `rls-intent-bad-${id}`],
        ),
      ),
    ).rejects.toThrow(/file_upload_intents_outcome_chk/);
  });

  it('lets only the SYSTEM purge delete stored files, and keeps releases write-only for admins', async () => {
    const fileId = randomUUID();
    await owner.query(
      `INSERT INTO stored_files (id, owner_user_id, container, blob_name, original_name, content_type, size_bytes, sha256)
       VALUES ($1, $2, 'clean', $3, 'x.jpg', 'image/jpeg', 1, repeat('c', 64))`,
      [fileId, adminStaff, `rls-purge-${fileId}`],
    );
    const admin = { role: 'AUTOHUB_ADMIN', userId: adminStaff };
    const removed = await asApp(admin, 'DELETE FROM stored_files WHERE id = $1', [fileId]);
    expect(removed.rowCount).toBe(0);

    await asApp(admin, 'INSERT INTO stored_file_releases (stored_file_id) VALUES ($1)', [fileId]);
    const seen = await asApp(admin, 'SELECT 1 FROM stored_file_releases WHERE stored_file_id = $1', [fileId]);
    expect(seen.rowCount).toBe(0);
    await expect(
      asApp({ role: 'DEALER', userId: userA, dealerId: dealerA }, 'INSERT INTO stored_file_releases (stored_file_id) VALUES ($1)', [
        randomUUID(),
      ]),
    ).rejects.toThrow(/row-level security/);
  });
});
