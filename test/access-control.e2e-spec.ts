import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestApp, type SignedInUser } from './support/test-app.js';

/**
 * Authorization end to end: the permission matrix (RBAC) at the edge and
 * tenant isolation (PostgreSQL RLS) underneath it.
 */
describe('Access control (e2e)', () => {
  const t = new TestApp();
  const as = (user: SignedInUser) => ({
    get: (path: string) => t.http().get(path).set('Authorization', `Bearer ${user.accessToken}`),
    post: (path: string) => t.http().post(path).set('Authorization', `Bearer ${user.accessToken}`),
    patch: (path: string) => t.http().patch(path).set('Authorization', `Bearer ${user.accessToken}`),
  });

  let dealerA: string;
  let dealerB: string;
  let adminA: SignedInUser;
  let userA: SignedInUser;
  let colleagueA: SignedInUser;
  let userB: SignedInUser;
  let staff: SignedInUser;
  let auditor: SignedInUser;

  beforeAll(async () => {
    await t.start();
    [dealerA, dealerB] = [await t.createDealer(), await t.createDealer()];
    adminA = await t.signIn(await t.createUser('DEALER_ADMIN', dealerA));
    userA = await t.signIn(await t.createUser('DEALER_USER', dealerA));
    colleagueA = await t.signIn(await t.createUser('DEALER_USER', dealerA));
    await t.resetRateLimits();
    userB = await t.signIn(await t.createUser('DEALER_USER', dealerB));
    staff = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    auditor = await t.signIn(await t.createUser('READONLY_AUDITOR'));
  });
  beforeEach(async () => {
    await t.resetRateLimits();
  });
  afterAll(async () => {
    await t.stop();
  });

  describe('RBAC', () => {
    it('denies a route the role has no permission for, and audits the denial', async () => {
      await as(userA).get('/api/v1/users').expect(403);

      const { rows } = await t.owner.query(
        `SELECT outcome FROM audit_logs WHERE action = 'authz.access_denied' AND actor_user_id = $1`,
        [userA.id],
      );
      expect(rows).toEqual([{ outcome: 'DENIED' }]);
    });

    it('lets a read-only auditor read but never write', async () => {
      await as(auditor).get('/api/v1/users').expect(200);
      await as(auditor).get('/api/v1/audit-logs').expect(200);
      await as(auditor)
        .post('/api/v1/users')
        .send({ email: 'x@test.autohub.local', fullName: 'X', role: 'NISSAN_JAPAN' })
        .expect(403);
    });

    it('lets staff create an invited (pending) user — never an active one', async () => {
      const email = `invited.${Date.now()}@test.autohub.local`;
      const res = await as(staff)
        .post('/api/v1/users')
        .send({ email, fullName: 'Invited Dealer', role: 'DEALER_USER', dealerId: dealerB })
        .expect(201);
      expect(res.body).toMatchObject({ email, status: 'PENDING_ACTIVATION', dealerId: dealerB, mfaEnabled: false });
      expect((await t.deliverMail()).some((m) => m.to === email)).toBe(true);
    });

    it('rejects a dealer role without a dealer (and a platform role with one)', async () => {
      await as(staff)
        .post('/api/v1/users')
        .send({ email: 'orphan@test.autohub.local', fullName: 'Orphan', role: 'DEALER_USER' })
        .expect(400);
      await as(staff)
        .post('/api/v1/users')
        .send({ email: 'odd@test.autohub.local', fullName: 'Odd', role: 'AUTOHUB_ADMIN', dealerId: dealerA })
        .expect(400);
    });

    it('cuts off a suspended user immediately, even with an unexpired access token', async () => {
      const victim = await t.signIn(await t.createUser('DEALER_USER', dealerB));
      await as(victim).get('/api/v1/users/me').expect(200);

      await as(staff).patch(`/api/v1/users/${victim.id}/status`).send({ status: 'SUSPENDED' }).expect(200);

      await as(victim).get('/api/v1/users/me').expect(401);
    });
  });

  describe('tenant isolation (RLS)', () => {
    it('shows a dealer admin only the users of their own dealership', async () => {
      const res = await as(adminA).get('/api/v1/users?limit=100').expect(200);
      const dealerIds = new Set(res.body.items.map((u: { dealerId: string }) => u.dealerId));
      expect(dealerIds).toEqual(new Set([dealerA]));
      const ids = res.body.items.map((u: { id: string }) => u.id);
      expect(ids).toEqual(expect.arrayContaining([adminA.id, userA.id, colleagueA.id]));
      expect(ids).not.toContain(userB.id);
    });

    it('shows staff users across all dealerships', async () => {
      // Filtered per dealership, so the result does not depend on how many users the test database holds.
      const idsIn = async (dealerId: string) =>
        (await as(staff).get(`/api/v1/users?dealerId=${dealerId}&limit=100`).expect(200)).body.items.map((u: { id: string }) => u.id);
      expect(await idsIn(dealerA)).toEqual(expect.arrayContaining([userA.id, adminA.id]));
      expect(await idsIn(dealerB)).toEqual(expect.arrayContaining([userB.id]));
    });

    it('reports MFA status on the profile', async () => {
      const res = await as(userA).get('/api/v1/users/me').expect(200);
      expect(res.body).toMatchObject({ id: userA.id, mfaEnabled: true, dealerId: dealerA });
      expect(res.body.permissions).toContain('files:upload');
      expect(res.body).not.toHaveProperty('passwordHash');
    });
  });

  describe('files', () => {
    let fileId: string;

    it('accepts a photo, strips its EXIF/GPS metadata and stores a SHA-256', async () => {
      const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#c3002f' } })
        .jpeg()
        .withExif({ IFD0: { Make: 'LeakyCam', Copyright: 'secret-location' } })
        .toBuffer();
      expect((await sharp(photo).metadata()).exif).toBeDefined();

      const res = await as(userA).post('/api/v1/files').attach('file', photo, 'IMG_0001.jpeg').expect(201);
      expect(res.body).toMatchObject({ status: 'CLEAN', contentType: 'image/jpeg', originalName: 'IMG_0001.jpg' });
      expect(res.body.sha256).toMatch(/^[0-9a-f]{64}$/);
      fileId = res.body.id;

      const link = await as(userA).get(`/api/v1/files/${fileId}/download-url`).expect(200);
      const download = await fetch(link.body.url);
      expect(download.status).toBe(200);
      const stored = Buffer.from(await download.arrayBuffer());
      expect((await sharp(stored).metadata()).exif).toBeUndefined();
      expect(stored.includes('secret-location')).toBe(false);
    });

    it('shares a file within the dealership and with staff', async () => {
      await as(colleagueA).get(`/api/v1/files/${fileId}`).expect(200);
      await as(staff).get(`/api/v1/files/${fileId}`).expect(200);
    });

    it('hides a file from another dealership as 404 (not 403), so ids cannot be probed', async () => {
      await as(userB).get(`/api/v1/files/${fileId}`).expect(404);
      await as(userB).get(`/api/v1/files/${fileId}/download-url`).expect(404);
    });

    it('rejects a disguised executable by its real content (magic bytes)', async () => {
      const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(510, 0x90)]);
      await as(userA).post('/api/v1/files').attach('file', exe, { filename: 'invoice.pdf', contentType: 'application/pdf' }).expect(415);

      const { rows } = await t.owner.query(
        `SELECT 1 FROM audit_logs WHERE action = 'files.rejected' AND actor_user_id = $1`,
        [userA.id],
      );
      expect(rows).toHaveLength(1);
    });

    it('rejects a PDF that carries JavaScript', async () => {
      const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\n%%EOF');
      await as(userA).post('/api/v1/files').attach('file', pdf, 'terms.pdf').expect(415);
    });

    it('requires a file', async () => {
      await as(userA).post('/api/v1/files').expect(400);
    });
  });
});
