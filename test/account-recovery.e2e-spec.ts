import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_DAILY_OTP_FAILURES } from '../src/modules/auth/password/password-reset.service.js';
import { MaintenanceService, PURGE_LOCK_KEY } from '../src/modules/maintenance/maintenance.service.js';
import { STRONG_PASSWORD, TestApp } from './support/test-app.js';

describe('Account recovery and administration (e2e)', () => {
  const t = new TestApp();

  beforeAll(async () => {
    await t.start();
  });
  beforeEach(async () => {
    await t.resetRateLimits();
  });
  afterAll(async () => {
    await t.stop();
  });

  describe('reset-code brute force', () => {
    it(`stops accepting codes after ${MAX_DAILY_OTP_FAILURES} wrong ones in a day — across reissued codes`, async () => {
      // A pending account (like the first admin from the CLI): taking it over would be a full compromise.
      const user = await t.createUser('AUTOHUB_ADMIN');
      await t.owner.query(`UPDATE users SET status = 'PENDING_ACTIVATION', password_hash = NULL WHERE id = $1`, [user.id]);

      const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
      let failures = 0;
      while (failures < MAX_DAILY_OTP_FAILURES) {
        await t.http().post('/api/v1/auth/password/forgot').send({ email: user.email }).expect(202);
        const code = await t.mailedCodeFor(user.email);
        for (let i = 0; i < 5 && failures < MAX_DAILY_OTP_FAILURES; i++, failures++) {
          await t.resetRateLimits();
          await t.http().post('/api/v1/auth/password/verify-code').send({ email: user.email, code: wrong(code) }).expect(400);
        }
        // Skip the one-minute resend cooldown.
        await t.owner.query(`UPDATE auth_challenges SET created_at = created_at - interval '2 minutes' WHERE user_id = $1`, [user.id]);
      }

      // The cap is reached: no new code is issued or sent for the next 24 hours.
      const before = (await t.deliverMail()).filter((m) => m.to === user.email).length;
      await t.http().post('/api/v1/auth/password/forgot').send({ email: user.email }).expect(202);
      const after = await t.deliverMail();
      const newMail = after.filter((m) => m.to === user.email).slice(before);
      expect(newMail.some((m) => /verification code is/.test(m.text))).toBe(false);

      const locked = await t.owner.query(`SELECT 1 FROM audit_logs WHERE action = 'auth.password_reset.locked' AND actor_user_id = $1`, [user.id]);
      expect(locked.rowCount).toBe(1);
      expect(after.some((m) => m.to === user.email && /Password reset blocked/.test(m.subject))).toBe(true);
    });
  });

  describe('admin-assisted MFA reset', () => {
    it('removes the factor, signs the user out and requires a new enrolment', async () => {
      const admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      const otherAdmin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      const target = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      await t.resetRateLimits();

      const res = await t.http().post(`/api/v1/users/${target.id}/mfa/reset`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(res.body).toMatchObject({ id: target.id, mfaEnabled: false });

      // Signed out everywhere, and the next sign-in demands enrolment again.
      await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${target.accessToken}`).expect(401);
      const login = await t.http().post('/api/v1/auth/login').send({ email: target.email, password: STRONG_PASSWORD }).expect(200);
      expect(login.body.next).toBe('MFA_ENROLL');

      // The user and every OTHER admin are told.
      const mail = await t.deliverMail();
      expect(mail.some((m) => m.to === target.email && /Two-step verification was reset/.test(m.subject))).toBe(true);
      expect(mail.some((m) => m.to === otherAdmin.email && /administrator MFA reset/.test(m.subject))).toBe(true);
      expect(mail.some((m) => m.to === admin.email && /administrator MFA reset/.test(m.subject))).toBe(false);
    });

    it('is refused for your own account and for non-admins', async () => {
      const admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      const auditor = await t.signIn(await t.createUser('READONLY_AUDITOR'));
      await t.http().post(`/api/v1/users/${admin.id}/mfa/reset`).set('Authorization', `Bearer ${admin.accessToken}`).expect(400);
      await t.http().post(`/api/v1/users/${admin.id}/mfa/reset`).set('Authorization', `Bearer ${auditor.accessToken}`).expect(403);
    });
  });

  describe('list filters', () => {
    it('filters users and audit entries', async () => {
      const admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      const users = await t.http().get('/api/v1/users?role=READONLY_AUDITOR&limit=100').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(users.body.items.length).toBeGreaterThan(0);
      expect(users.body.items.every((u: { role: string }) => u.role === 'READONLY_AUDITOR')).toBe(true);

      const audit = await t.http()
        .get(`/api/v1/audit-logs?action=auth.login.succeeded&actorUserId=${admin.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);
      expect(audit.body.items.length).toBeGreaterThan(0);
      expect(audit.body.items.every((a: { action: string; actorUserId: string }) => a.action === 'auth.login.succeeded' && a.actorUserId === admin.id)).toBe(true);

      await t.http().get('/api/v1/audit-logs?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z').set('Authorization', `Bearer ${admin.accessToken}`).expect(400);
    });
  });

  describe('maintenance', () => {
    it('purges long-expired sessions, and skips the round while another replica holds the lock', async () => {
      const user = await t.signIn(await t.createUser('DEALER_USER', await t.createDealer()));
      await t.owner.query(`UPDATE sessions SET expires_at = now() - interval '31 days' WHERE user_id = $1`, [user.id]);
      const maintenance = t.app.get(MaintenanceService);

      const otherReplica = await t.owner.connect();
      try {
        await otherReplica.query('BEGIN');
        await otherReplica.query('SELECT pg_advisory_xact_lock($1)', [PURGE_LOCK_KEY]);
        expect((await maintenance.purge()).ran).toBe(false);
      } finally {
        await otherReplica.query('ROLLBACK');
        otherReplica.release();
      }

      expect((await maintenance.purge()).ran).toBe(true);
      const { rows } = await t.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM sessions WHERE user_id = $1`, [user.id]);
      expect(rows[0]!.n).toBe(0);
    });
  });
});
