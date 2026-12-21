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
    get: (path: string) =>
      t.http().get(path).set('Authorization', `Bearer ${user.accessToken}`),
    post: (path: string) =>
      t.http().post(path).set('Authorization', `Bearer ${user.accessToken}`),
    patch: (path: string) =>
      t.http().patch(path).set('Authorization', `Bearer ${user.accessToken}`),
    delete: (path: string) =>
      t.http().delete(path).set('Authorization', `Bearer ${user.accessToken}`),
  });

  let dealerA: string;
  let dealerB: string;
  let userA: SignedInUser;
  let colleagueA: SignedInUser;
  let userB: SignedInUser;
  let staff: SignedInUser;
  let auditor: SignedInUser;

  beforeAll(async () => {
    await t.start();
    [dealerA, dealerB] = [await t.createDealer(), await t.createDealer()];
    userA = await t.signIn(await t.createUser('DEALER', dealerA));
    colleagueA = await t.signIn(await t.createUser('DEALER', dealerA));
    await t.resetRateLimits();
    userB = await t.signIn(await t.createUser('DEALER', dealerB));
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
        .send({
          email: 'x@test.autohub.local',
          fullName: 'X',
          role: 'HEIWA_AUTO',
        })
        .expect(403);
    });

    it('lets staff create an invited (pending) user — never an active one', async () => {
      const email = `invited.${Date.now()}@test.autohub.local`;
      const since = await t.dbNow();
      const res = await as(staff)
        .post('/api/v1/users')
        .send({
          email,
          fullName: 'Invited Dealer',
          role: 'DEALER',
          dealerId: dealerB,
        })
        .expect(201);
      expect(res.body).toMatchObject({
        email,
        status: 'PENDING_ACTIVATION',
        dealerId: dealerB,
      });
      expect((await t.queuedMailSince(since)).some((m) => m.to === email)).toBe(
        true,
      );
    });

    it('rejects a dealer role without a dealer (and a platform role with one)', async () => {
      await as(staff)
        .post('/api/v1/users')
        .send({
          email: 'orphan@test.autohub.local',
          fullName: 'Orphan',
          role: 'DEALER',
        })
        .expect(400);
      await as(staff)
        .post('/api/v1/users')
        .send({
          email: 'odd@test.autohub.local',
          fullName: 'Odd',
          role: 'AUTOHUB_ADMIN',
          dealerId: dealerA,
        })
        .expect(400);
    });

    it('cuts off a suspended user immediately, even with an unexpired access token', async () => {
      const victim = await t.signIn(await t.createUser('DEALER', dealerB));
      await as(victim).get('/api/v1/users/me').expect(200);

      await as(staff)
        .patch(`/api/v1/users/${victim.id}/status`)
        .send({ status: 'SUSPENDED' })
        .expect(200);

      await as(victim).get('/api/v1/users/me').expect(401);

      // Signing in again: the right password is told the account is suspended; a wrong one stays generic.
      const login = (password: string) =>
        t
          .http()
          .post('/api/v1/auth/login')
          .send({ email: victim.email, password });
      expect((await login(victim.password).expect(403)).body.message).toBe(
        'Your account has been suspended. Please contact your administrator.',
      );
      expect(
        (await login(`${victim.password}x`).expect(401)).body.message,
      ).toBe('Invalid email or password');
    });
  });

  describe('user administration', () => {
    it('lets staff edit name, role and dealership, applying the change on the next request', async () => {
      const target = await t.signIn(await t.createUser('DEALER', dealerB));

      const renamed = await as(staff)
        .patch(`/api/v1/users/${target.id}`)
        .send({ fullName: 'Renamed User' })
        .expect(200);
      expect(renamed.body).toMatchObject({
        id: target.id,
        fullName: 'Renamed User',
        role: 'DEALER',
        dealerId: dealerB,
      });

      // Dealer of one dealership -> Nissan reviewer; the existing token picks up the new role.
      await as(target).get('/api/v1/dealers').expect(403);
      const moved = await as(staff)
        .patch(`/api/v1/users/${target.id}`)
        .send({ role: 'NISSAN_NZ', dealerId: null })
        .expect(200);
      expect(moved.body).toMatchObject({ role: 'NISSAN_NZ', dealerId: null });
      await as(target).get('/api/v1/dealers').expect(200);

      // Role and dealership must still fit together; own role is off limits.
      await as(staff)
        .patch(`/api/v1/users/${target.id}`)
        .send({ role: 'DEALER' })
        .expect(400);
      await as(staff)
        .patch(`/api/v1/users/${target.id}`)
        .send({ dealerId: dealerA })
        .expect(400);
      await as(staff)
        .patch(`/api/v1/users/${staff.id}`)
        .send({ role: 'HEIWA_AUTO', dealerId: null })
        .expect(400);
      await as(staff).patch(`/api/v1/users/${target.id}`).send({}).expect(400);
      await as(auditor)
        .patch(`/api/v1/users/${target.id}`)
        .send({ fullName: 'Nope' })
        .expect(403);
      await as(userA)
        .patch(`/api/v1/users/${colleagueA.id}`)
        .send({ fullName: 'Nope' })
        .expect(403);

      const { rows } = await t.owner.query(
        `SELECT metadata FROM audit_logs WHERE action = 'users.updated' AND target_id = $1 ORDER BY occurred_at`,
        [target.id],
      );
      expect(rows.at(-1).metadata).toMatchObject({
        roleFrom: 'DEALER',
        roleTo: 'NISSAN_NZ',
        dealerFrom: dealerB,
        dealerTo: null,
      });
    });

    it('deletes an account without history, but not one with purchases or files, nor their own', async () => {
      const invited = await as(staff)
        .post('/api/v1/users')
        .send({
          email: `delete.me.${Date.now()}@test.autohub.local`,
          fullName: 'Delete Me',
          role: 'HEIWA_AUTO',
        })
        .expect(201);
      await as(auditor).delete(`/api/v1/users/${invited.body.id}`).expect(403);
      await as(staff).delete(`/api/v1/users/${invited.body.id}`).expect(204);
      await as(staff).delete(`/api/v1/users/${invited.body.id}`).expect(404);

      // A signed-in user (sessions) without business records is deleted with them.
      const signedIn = await t.signIn(await t.createUser('DEALER', dealerB));
      await as(staff).delete(`/api/v1/users/${signedIn.id}`).expect(204);
      await as(signedIn).get('/api/v1/users/me').expect(401);
      const { rows: sessions } = await t.owner.query(
        'SELECT 1 FROM sessions WHERE user_id = $1',
        [signedIn.id],
      );
      expect(sessions).toHaveLength(0);

      // An uploader keeps their account: suspend instead.
      const uploader = await t.signIn(await t.createUser('DEALER', dealerB));
      const photo = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#123456' },
      })
        .jpeg()
        .toBuffer();
      await t
        .http()
        .post('/api/v1/files')
        .set('Authorization', `Bearer ${uploader.accessToken}`)
        .attach('file', photo, 'p.jpg')
        .expect(201);
      const blocked = await as(staff)
        .delete(`/api/v1/users/${uploader.id}`)
        .expect(409);
      expect(blocked.body.message).toContain('Suspend the account instead');

      await as(staff).delete(`/api/v1/users/${staff.id}`).expect(400);

      const { rows } = await t.owner.query(
        `SELECT 1 FROM audit_logs WHERE action = 'users.deleted' AND target_id = $1`,
        [invited.body.id],
      );
      expect(rows).toHaveLength(1);
    });
  });

  describe('tenant isolation (RLS)', () => {
    it('gives a dealer no user list and no dealership team routes', async () => {
      await as(userA).get('/api/v1/users?limit=100').expect(403);
      // GET /dealers/:id/users is the staff and Nissan users panel: a dealer may not read it, even as 'me'.
      await as(userA).get('/api/v1/dealers/me/users').expect(403);
      await as(userA)
        .post('/api/v1/dealers/me/users')
        .send({ email: 'x@test.autohub.local', fullName: 'X' })
        .expect(404);
    });

    it('shows staff users across all dealerships', async () => {
      // Filtered per dealership, so the result does not depend on how many users the test database holds.
      const idsIn = async (dealerId: string) =>
        (
          await as(staff)
            .get(`/api/v1/users?dealerId=${dealerId}&limit=100`)
            .expect(200)
        ).body.items.map((u: { id: string }) => u.id);
      expect(await idsIn(dealerA)).toEqual(
        expect.arrayContaining([userA.id, colleagueA.id]),
      );
      expect(await idsIn(dealerB)).toEqual(expect.arrayContaining([userB.id]));
    });

    it('opens one user by id with their dealership, and 404s an unknown id', async () => {
      const res = await as(auditor)
        .get(`/api/v1/users/${userA.id}`)
        .expect(200);
      expect(res.body).toMatchObject({
        id: userA.id,
        role: 'DEALER',
        dealerId: dealerA,
        dealer: { id: dealerA },
      });
      expect(res.body.dealer.legalTradingName).toEqual(expect.any(String));
      expect(res.body).not.toHaveProperty('passwordHash');

      const platform = await as(staff)
        .get(`/api/v1/users/${auditor.id}`)
        .expect(200);
      expect(platform.body).toMatchObject({
        id: auditor.id,
        role: 'READONLY_AUDITOR',
        dealerId: null,
        dealer: null,
      });

      await as(staff)
        .get('/api/v1/users/00000000-0000-4000-8000-000000000000')
        .expect(404);
      await as(staff).get('/api/v1/users/not-a-uuid').expect(400);
      await as(userA).get(`/api/v1/users/${userA.id}`).expect(403);
    });

    it('counts users per role, every role in display order, with the same filters as the list', async () => {
      const res = await as(staff)
        .get(`/api/v1/users/roles?dealerId=${dealerB}`)
        .expect(200);
      expect(res.body.items.map((i: { role: string }) => i.role)).toEqual([
        'AUTOHUB_ADMIN',
        'READONLY_AUDITOR',
        'HEIWA_AUTO',
        'DEALER',
        'NISSAN_FINANCIAL_SERVICES',
        'NISSAN_NZ',
      ]);
      expect(res.body.items[0]).toEqual({
        role: 'AUTOHUB_ADMIN',
        label: 'Autohub Administrator',
        count: 0,
      });

      const list = await as(staff)
        .get(`/api/v1/users?dealerId=${dealerB}&page=1&limit=100`)
        .expect(200);
      const dealerCount = res.body.items.find(
        (i: { role: string }) => i.role === 'DEALER',
      ).count;
      expect(dealerCount).toBe(list.body.total);
      expect(res.body.all).toBe(list.body.total);

      await as(staff).get('/api/v1/users/roles?role=DEALER').expect(400);
      await as(auditor).get('/api/v1/users/roles').expect(200);
      await as(userA).get('/api/v1/users/roles').expect(403);
    });

    it('returns the profile without permissions, dealerId or credential fields', async () => {
      const res = await as(userA).get('/api/v1/users/me').expect(200);
      expect(res.body).toMatchObject({ id: userA.id });
      expect(res.body).not.toHaveProperty('mfaEnabled');
      expect(res.body).not.toHaveProperty('permissions');
      expect(res.body).not.toHaveProperty('dealerId');
      expect(res.body).not.toHaveProperty('passwordHash');
    });
  });

  describe('files', () => {
    let fileId: string;

    it('accepts a photo, strips its EXIF/GPS metadata and stores a SHA-256', async () => {
      const photo = await sharp({
        create: { width: 64, height: 48, channels: 3, background: '#c3002f' },
      })
        .jpeg()
        .withExif({ IFD0: { Make: 'LeakyCam', Copyright: 'secret-location' } })
        .toBuffer();
      expect((await sharp(photo).metadata()).exif).toBeDefined();

      const res = await as(userA)
        .post('/api/v1/files')
        .attach('file', photo, 'IMG_0001.jpeg')
        .expect(201);
      expect(res.body).toMatchObject({
        status: 'CLEAN',
        contentType: 'image/jpeg',
        originalName: 'IMG_0001.jpg',
      });
      expect(res.body.sha256).toMatch(/^[0-9a-f]{64}$/);
      fileId = res.body.id;

      const link = await as(userA)
        .get(`/api/v1/files/${fileId}/download-url`)
        .expect(200);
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
      await as(userA)
        .post('/api/v1/files')
        .attach('file', exe, {
          filename: 'invoice.pdf',
          contentType: 'application/pdf',
        })
        .expect(415);

      const { rows } = await t.owner.query(
        `SELECT 1 FROM audit_logs WHERE action = 'files.rejected' AND actor_user_id = $1`,
        [userA.id],
      );
      expect(rows).toHaveLength(1);
    });

    it('rejects a PDF that carries JavaScript', async () => {
      const pdf = Buffer.from(
        '%PDF-1.7\n1 0 obj << /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\n%%EOF',
      );
      await as(userA)
        .post('/api/v1/files')
        .attach('file', pdf, 'terms.pdf')
        .expect(415);
    });

    it('requires a file', async () => {
      await as(userA).post('/api/v1/files').expect(400);
    });
  });
});
