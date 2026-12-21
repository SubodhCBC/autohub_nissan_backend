import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestApp, type SignedInUser } from './support/test-app.js';

describe('Notifications, Admin Dashboard & Audit CSV Export (e2e)', () => {
  const t = new TestApp();
  let admin: SignedInUser;
  let auditor: SignedInUser;
  let heiwa: SignedInUser;
  let applicantA: SignedInUser;
  let userA1: SignedInUser;
  let userA2: SignedInUser;
  let userB: SignedInUser;
  let dealerAId: string;
  let dealerBId: string;
  let dealerPendingId: string;
  let dealerRejectedId: string;
  let rejectedUser: SignedInUser;

  beforeAll(async () => {
    await t.start();
    dealerAId = await t.createDealer('APPROVED');
    dealerBId = await t.createDealer('APPROVED');
    dealerPendingId = await t.createDealer('PENDING_APPROVAL');
    dealerRejectedId = await t.createDealer('REJECTED');
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    auditor = await t.signIn(await t.createUser('READONLY_AUDITOR'));
    heiwa = await t.signIn(await t.createUser('HEIWA_AUTO'));
    applicantA = await t.signIn(await t.createUser('DEALER', dealerPendingId));
    rejectedUser = await t.signIn(await t.createUser('DEALER', dealerRejectedId));
    userA1 = await t.signIn(await t.createUser('DEALER', dealerAId));
    userA2 = await t.signIn(await t.createUser('DEALER', dealerAId));
    userB = await t.signIn(await t.createUser('DEALER', dealerBId));
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  /**
   * One notification from the user's inbox, following the cursor: other suites publish vehicles in
   * parallel (each one a STOCK_NEW for every dealer), so it need not be on the first page.
   */
  async function findInInbox(user: SignedInUser, id: string): Promise<{ id: string; unread: boolean } | undefined> {
    let cursor: string | undefined;
    do {
      const res = await t
        .http()
        .get('/api/v1/notifications')
        .query({ limit: 100, ...(cursor ? { cursor } : {}) })
        .set('Authorization', `Bearer ${user.accessToken}`)
        .expect(200);
      const hit = res.body.items.find((i: { id: string }) => i.id === id);
      if (hit) return hit;
      cursor = res.body.nextCursor ?? undefined;
    } while (cursor);
    return undefined;
  }

  it('scopes notifications by role and tenant with independent per-user read state', async () => {
    const tag = Date.now().toString(36);
    const { rows: [stockNotif] } = await t.owner.query<{ id: string }>(
      `INSERT INTO notifications (id, type, title, description, target_role, dealer_id, link_url)
       VALUES (gen_random_uuid(), 'STOCK_NEW', $1, 'New arrivals', 'DEALER', NULL, '/dealer/stocks')
       RETURNING id`,
      [`New stock ${tag}`],
    );
    const { rows: [dealerANotif] } = await t.owner.query<{ id: string }>(
      `INSERT INTO notifications (id, type, title, description, target_role, dealer_id, link_url)
       VALUES (gen_random_uuid(), 'PURCHASE_CONFIRMED', $1, 'Dealer A only', 'DEALER', $2, '/dealer/purchases')
       RETURNING id`,
      [`Dealer A alert ${tag}`, dealerAId],
    );
    const { rows: [applicantNotif] } = await t.owner.query<{ id: string }>(
      `INSERT INTO notifications (id, type, title, description, target_role, dealer_id, link_url)
       VALUES (gen_random_uuid(), 'DEALER_RETURNED', $1, 'Action needed', 'DEALER', $2, '/dealer/profile')
       RETURNING id`,
      [`Applicant alert ${tag}`, dealerPendingId],
    );

    // A dealer awaiting approval browses stock, so it sees STOCK_NEW and its own dealership's notification.
    expect(await findInInbox(applicantA, stockNotif!.id)).toBeDefined();
    expect(await findInInbox(applicantA, applicantNotif!.id)).toBeDefined();

    // A rejected dealer may still sign in, but is not told about new stock (RLS hides it).
    expect(await findInInbox(rejectedUser, stockNotif!.id)).toBeUndefined();

    // Dealer B cannot see or mark Dealer A's private notification.
    const dealerBRes = await t
      .http()
      .get('/api/v1/notifications?limit=50')
      .set('Authorization', `Bearer ${userB.accessToken}`)
      .expect(200);
    expect(dealerBRes.body.items.some((i: { id: string }) => i.id === dealerANotif!.id)).toBe(false);
    await t
      .http()
      .post(`/api/v1/notifications/${dealerANotif!.id}/read`)
      .set('Authorization', `Bearer ${userB.accessToken}`)
      .expect(404);

    // AutoHub Admin does not see dealer-targeted alerts in their inbox.
    const adminRes = await t
      .http()
      .get('/api/v1/notifications?limit=50')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(adminRes.body.items.some((i: { id: string }) => i.id === dealerANotif!.id)).toBe(false);

    // Per-user read isolation within the same dealership.
    await t
      .http()
      .post(`/api/v1/notifications/${dealerANotif!.id}/read`)
      .set('Authorization', `Bearer ${userA1.accessToken}`)
      .expect(200);

    expect((await findInInbox(userA1, dealerANotif!.id))?.unread).toBe(false);
    expect((await findInInbox(userA2, dealerANotif!.id))?.unread).toBe(true);

    // Mark all read for userA2 leaves userA2 at 0 unread.
    const readAllRes = await t
      .http()
      .post('/api/v1/notifications/read-all')
      .set('Authorization', `Bearer ${userA2.accessToken}`)
      .expect(200);
    expect(readAllRes.body.unreadCount).toBe(0);
  });

  it('serves Admin Dashboard KPIs & CSV export only to admin/auditor and exports filtered audit CSV', async () => {
    await t.http().get('/api/v1/dashboard/summary').set('Authorization', `Bearer ${userA1.accessToken}`).expect(403);
    await t.http().get('/api/v1/dashboard/summary').set('Authorization', `Bearer ${heiwa.accessToken}`).expect(403);

    const summary = await t
      .http()
      .get('/api/v1/dashboard/summary?preset=30D')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(summary.body.pipeline).toHaveLength(6);
    expect(summary.body.monthlySeries.length).toBeGreaterThanOrEqual(6);
    expect(summary.body.kpis.purchaseCount.current).toBeTypeOf('number');
    expect(summary.body.period).toMatchObject({ comparisonLabel: '30 days', timeZone: 'Pacific/Auckland' });
    expect(summary.body.inventory.missingImagesCount).toBeTypeOf('number');
    expect(summary.body.endingSoonCounts.all).toBe(summary.body.inventory.liveNow);
    expect(summary.body.attentionTotal).toBeGreaterThanOrEqual(summary.body.attentionQueue.length);
    expect(summary.body.monthlySeries.at(-1)).toMatchObject({ from: expect.any(String), to: expect.any(String) });

    // Members: dealer users by Buy Now access, one bucket each. Counted as the change from a baseline.
    const members = async () =>
      (await t.http().get('/api/v1/dashboard/summary').set('Authorization', `Bearer ${auditor.accessToken}`).expect(200))
        .body.members as { total: number; active: number; restricted: number; suspended: number };
    const before = await members();
    expect(before.total).toBe(before.active + before.restricted + before.suspended);
    const open = await t.createDealer('APPROVED');
    const stopped = await t.createDealer('APPROVED');
    await t.owner.query(
      `UPDATE dealers SET purchasing_stopped_at = now(), purchasing_stopped_by_name = 'Test Nissan' WHERE id = $1`,
      [stopped],
    );
    const suspendedDealer = await t.createDealer('SUSPENDED');
    const pendingDealer = await t.createDealer('PENDING_APPROVAL');
    const setStatus = (id: string, status: string) =>
      t.owner.query(`UPDATE users SET status = $2 WHERE id = $1`, [id, status]);

    await t.createUser('DEALER', open); // active
    const ownRestriction = await t.createUser('DEALER', open); // restricted: their own
    await t.owner.query(
      `INSERT INTO dealer_user_restrictions (id, dealer_id, email, user_name, reason, restricted_by_role, restricted_by_name)
       VALUES (gen_random_uuid(), $1, $2, 'Test', 'Overdue invoice', 'NISSAN_NZ', 'Test Nissan')`,
      [open, ownRestriction.email],
    );
    await t.createUser('DEALER', stopped); // restricted: the dealership
    await setStatus((await t.createUser('DEALER', stopped)).id, 'SUSPENDED'); // suspended wins over restricted
    await t.createUser('DEALER', suspendedDealer); // suspended: the dealership
    await setStatus((await t.createUser('DEALER', open)).id, 'PENDING_ACTIVATION'); // left out
    await t.createUser('DEALER', pendingDealer); // left out
    await t.createUser('AUTOHUB_ADMIN'); // left out

    const after = await members();
    expect({
      total: after.total - before.total,
      active: after.active - before.active,
      restricted: after.restricted - before.restricted,
      suspended: after.suspended - before.suspended,
    }).toEqual({ total: 5, active: 1, restricted: 2, suspended: 2 });

    // CUSTOM: NZ calendar days, given in either order.
    const custom = await t
      .http()
      .get('/api/v1/dashboard/summary?preset=CUSTOM&from=2026-12-14&to=2026-12-01')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(custom.body.period).toMatchObject({
      label: '1 Dec 2026 – 14 Dec 2026',
      from: '2026-11-30T11:00:00.000Z',
      to: '2026-12-14T11:00:00.000Z',
      days: 14,
    });

    const dashCsv = await t
      .http()
      .get('/api/v1/dashboard/export?preset=30D')
      .set('Authorization', `Bearer ${auditor.accessToken}`)
      .expect(200);
    expect(dashCsv.headers['content-type']).toContain('text/csv');
    expect(dashCsv.text).toContain('Programme overview');
    expect(dashCsv.text).toContain('Previous 30 days');
    expect(dashCsv.text).toContain('Active dealers (bought at least once)');

    await t.http().get('/api/v1/audit-logs/export').set('Authorization', `Bearer ${userA1.accessToken}`).expect(403);
    const auditCsv = await t
      .http()
      .get('/api/v1/audit-logs/export?actorRole=AUTOHUB_ADMIN&limit=50')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(auditCsv.headers['content-type']).toContain('text/csv');
    expect(auditCsv.headers['content-disposition']).toContain('attachment; filename="audit_log_');
    expect(auditCsv.text.split('\r\n')[0]).toBe(
      'occurred_at,category,action,outcome,actor_user_id,actor_name,actor_email,actor_role,target_type,target_id,ip_address,request_id,changes,metadata',
    );
    // Rows carry the actor's name and email, and searching by them finds the rows.
    const adminRow = auditCsv.text.split('\r\n').find((line) => line.includes(admin.id));
    expect(adminRow).toContain(admin.email);

    const byEmail = await t
      .http()
      .get('/api/v1/audit-logs')
      .query({ search: admin.email, page: 1, limit: 10 })
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(byEmail.body.total).toBeGreaterThan(0);
    expect(byEmail.body.items.every((i: { actorUserId: string }) => i.actorUserId === admin.id)).toBe(true);
    expect(byEmail.body.items[0].actor).toEqual({ fullName: 'Test AUTOHUB_ADMIN', email: admin.email });
  });
});
