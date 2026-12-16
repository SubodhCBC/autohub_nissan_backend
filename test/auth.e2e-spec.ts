import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { refreshCookieFrom, STRONG_PASSWORD, TestApp, TRUSTED_ORIGIN } from './support/test-app.js';

describe('Authentication (e2e)', () => {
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

  describe('rate limiting', () => {
    it('blocks an 11th sign-in attempt from the same client with 429 and Retry-After', async () => {
      const attempt = () => t.http().post('/api/v1/auth/login').send({ email: 'flood@test.autohub.local', password: 'irrelevant-pw' });
      for (let i = 0; i < 10; i++) expect((await attempt()).status).toBe(401);
      const blocked = await attempt();
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    });
  });

  describe('protected routes', () => {
    it('rejects a request without a token with 401 and a Bearer challenge', async () => {
      const res = await t.http().get('/api/v1/users/me').expect(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toMatchObject({ statusCode: 401, error: 'Unauthorized' });
      expect(res.body.requestId).toEqual(expect.any(String));
    });

    it('rejects a forged token', async () => {
      await t.http().get('/api/v1/users/me').set('Authorization', 'Bearer eyJhbGciOiJub25lIn0.e30.').expect(401);
    });

    it('sets hardened response headers', async () => {
      const res = await t.http().get('/api/v1/users/me');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('sign-in', () => {
    it('answers an unknown email and a wrong password identically', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const unknown = await t.http().post('/api/v1/auth/login').send({ email: 'nobody@test.autohub.local', password: 'whatever-password' }).expect(401);
      const wrong = await t.http().post('/api/v1/auth/login').send({ email: user.email, password: 'wrong-password-123' }).expect(401);
      expect(unknown.body.message).toBe(wrong.body.message);
    });

    it('never issues a session for a password alone (a code is emailed on every sign-in)', async () => {
      const user = await t.createUser('HEIWA_AUTO');
      const res = await t.http().post('/api/v1/auth/login').send({ email: user.email, password: user.password }).expect(200);
      expect(res.body).toEqual({
        next: 'OTP_VERIFY',
        challengeToken: expect.any(String),
        challengeExpiresAt: expect.any(String),
        codeExpiresAt: expect.any(String),
      });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await t.mailedCodeFor(user.email)).toMatch(/^\d{6}$/);
    });

    it('rejects unknown body fields (mass-assignment protection)', async () => {
      await t.http().post('/api/v1/auth/login').send({ email: 'a@b.co', password: 'x', role: 'AUTOHUB_ADMIN' }).expect(400);
    });

    it('signs in with the emailed code and returns the profile without secrets', async () => {
      const user = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));

      const me = await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${user.accessToken}`).expect(200);
      expect(me.body).toMatchObject({ email: user.email, role: 'AUTOHUB_ADMIN', purchasing: null });
      expect(Object.keys(me.body).sort()).toEqual(
        ['createdAt', 'email', 'fullName', 'id', 'lastLoginAt', 'purchasing', 'role', 'status'].sort(),
      );
      expect(JSON.stringify(me.body)).not.toMatch(/password|hash/i);
    });

    it('sets the refresh cookie HttpOnly, SameSite=Strict and scoped to /api/v1/auth', async () => {
      const user = await t.createUser('READONLY_AUDITOR');
      const challengeToken = await t.startSignIn(user);
      const res = await t
        .http()
        .post('/api/v1/auth/login/verify')
        .send({ challengeToken, code: await t.mailedCodeFor(user.email) })
        .expect(200);
      const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0] ?? '';
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Strict/i);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
      expect(res.body.refreshToken).toBeUndefined();
    });
  });

  describe('sign-in code', () => {
    const verify = (challengeToken: string, code: string) =>
      t.http().post('/api/v1/auth/login/verify').send({ challengeToken, code });
    const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

    it('accepts a code once; it cannot be replayed on the next sign-in', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const first = await t.startSignIn(user);
      const code = await t.mailedCodeFor(user.email);
      await verify(first, code).expect(200);
      await verify(first, code).expect(401);

      const second = await t.startSignIn(user);
      const next = await t.mailedCodeFor(user.email);
      if (next !== code) await verify(second, code).expect(401);
      await verify(second, next).expect(200);
    });

    it('a new sign-in replaces the earlier pending one', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const first = await t.startSignIn(user);
      const firstCode = await t.mailedCodeFor(user.email);
      const second = await t.startSignIn(user);
      const secondCode = await t.mailedCodeFor(user.email);

      await verify(first, firstCode).expect(401);
      await verify(first, secondCode).expect(401);
      await verify(second, secondCode).expect(200);
    });

    it('burns the sign-in after 5 wrong codes, even before the right one', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const challengeToken = await t.startSignIn(user);
      const code = await t.mailedCodeFor(user.email);
      for (let attempt = 0; attempt < 5; attempt++) await verify(challengeToken, wrongCode(code)).expect(401);
      await t.resetRateLimits(); // isolate the per-sign-in budget from the per-client one
      await verify(challengeToken, code).expect(401);

      const audit = await t.owner.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'auth.mfa.failed' AND actor_user_id = $1`, [user.id]);
      expect(audit.rows[0].n).toBe(5);
    });

    it('resends a fresh code at most once a minute and retires the old one', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const challengeToken = await t.startSignIn(user);
      const oldCode = await t.mailedCodeFor(user.email);

      const tooSoon = await t.http().post('/api/v1/auth/login/resend').send({ challengeToken }).expect(429);
      expect(tooSoon.body.message).toMatch(/wait \d+ seconds/);

      // Age the first code past the cooldown instead of waiting a minute.
      await t.owner.query(
        `UPDATE auth_challenges SET created_at = created_at - interval '2 minutes' WHERE user_id = $1 AND purpose = 'LOGIN_OTP'`,
        [user.id],
      );
      const resent = await t.http().post('/api/v1/auth/login/resend').send({ challengeToken }).expect(200);
      expect(resent.body).toEqual({ codeExpiresAt: expect.any(String) });
      const newCode = await t.mailedCodeFor(user.email);

      if (newCode !== oldCode) await verify(challengeToken, oldCode).expect(401);
      await verify(challengeToken, newCode).expect(200);
    });

    it('rejects a resend or verify with an unknown challenge token', async () => {
      const fake = 'x'.repeat(43);
      await t.http().post('/api/v1/auth/login/resend').send({ challengeToken: fake }).expect(401);
      await verify(fake, '123456').expect(401);
    });

    it('does not accept a password-reset code as a sign-in code', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      await t.http().post('/api/v1/auth/password/forgot').send({ email: user.email }).expect(202);
      const resetCode = await t.mailedCodeFor(user.email);
      const challengeToken = await t.startSignIn(user);
      const loginCode = await t.mailedCodeFor(user.email);
      if (resetCode !== loginCode) await verify(challengeToken, resetCode).expect(401);
      await verify(challengeToken, loginCode).expect(200);
    });
  });

  describe('refresh tokens', () => {
    it('rotates the refresh token and detects reuse of a consumed one', async () => {
      const user = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));

      const rotated = await t.http().post('/api/v1/auth/refresh').set('Origin', TRUSTED_ORIGIN).set('Cookie', user.refreshCookie).expect(200);
      const newCookie = refreshCookieFrom(rotated.headers['set-cookie']);
      expect(newCookie).not.toBe(user.refreshCookie);

      // The old token is replayed (as a thief would): the whole session is revoked…
      await t.http().post('/api/v1/auth/refresh').set('Origin', TRUSTED_ORIGIN).set('Cookie', user.refreshCookie).expect(401);
      // …so the legitimate, newer token and the access token stop working too.
      await t.http().post('/api/v1/auth/refresh').set('Origin', TRUSTED_ORIGIN).set('Cookie', newCookie).expect(401);
      await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${rotated.body.accessToken}`).expect(401);
    });

    it('refuses a refresh from an untrusted or missing Origin (CSRF)', async () => {
      const user = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      await t.http().post('/api/v1/auth/refresh').set('Cookie', user.refreshCookie).expect(403);
      await t.http().post('/api/v1/auth/refresh').set('Origin', 'https://evil.example').set('Cookie', user.refreshCookie).expect(403);
    });
  });

  describe('logout', () => {
    it('revokes the session immediately — the access token stops working', async () => {
      const user = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${user.accessToken}`).expect(200);
      await t.http().post('/api/v1/auth/logout').set('Origin', TRUSTED_ORIGIN).set('Cookie', user.refreshCookie).expect(204);
      await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${user.accessToken}`).expect(401);
    });
  });

  describe('account lockout', () => {
    it('blocks a client after 5 failures — even the correct password — without locking the account for everyone', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      for (let attempt = 0; attempt < 5; attempt++) {
        await t.http().post('/api/v1/auth/login').send({ email: user.email, password: `wrong-password-${attempt}` }).expect(401);
      }
      await t.http().post('/api/v1/auth/login').send({ email: user.email, password: user.password }).expect(401);

      // The ACCOUNT is not locked (a different client could still sign in): one attacker cannot lock the owner out.
      const { rows } = await t.owner.query('SELECT locked_until, failed_login_count FROM users WHERE id = $1', [user.id]);
      expect(rows[0]).toEqual({ locked_until: null, failed_login_count: 5 });
      const audit = await t.owner.query(`SELECT 1 FROM audit_logs WHERE action = 'auth.signin.client_blocked' AND actor_user_id = $1`, [user.id]);
      expect(audit.rowCount).toBe(1);
    });

    it('counts concurrent wrong passwords exactly (no race past the budget)', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          t.http().post('/api/v1/auth/login').send({ email: user.email, password: `parallel-wrong-${i}` }),
        ),
      );
      expect(attempts.every((res) => res.status === 401)).toBe(true);
      // Only the first 5 failures are counted; the rest arrive after the client is blocked.
      const { rows } = await t.owner.query('SELECT failed_login_count FROM users WHERE id = $1', [user.id]);
      expect(rows[0].failed_login_count).toBe(5);
    });

    it('locks the account itself once failures from all clients reach the account-wide limit', async () => {
      const user = await t.createUser('AUTOHUB_ADMIN');
      await t.owner.query('UPDATE users SET failed_login_count = 19 WHERE id = $1', [user.id]);
      await t.http().post('/api/v1/auth/login').send({ email: user.email, password: 'one-more-wrong-password' }).expect(401);
      const { rows } = await t.owner.query('SELECT locked_until FROM users WHERE id = $1', [user.id]);
      expect(rows[0].locked_until).not.toBeNull();
    });
  });

  describe('password reset / account activation', () => {
    it('resets the password with the emailed code and signs out every session', async () => {
      const user = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
      const newPassword = 'a-brand-new-long-passphrase-7';

      await t.http().post('/api/v1/auth/password/forgot').send({ email: user.email }).expect(202);
      const code = await t.mailedCodeFor(user.email);

      await t.http().post('/api/v1/auth/password/verify-code').send({ email: user.email, code: code === '000000' ? '111111' : '000000' }).expect(400);
      const { body } = await t.http().post('/api/v1/auth/password/verify-code').send({ email: user.email, code }).expect(200);

      await t.http().post('/api/v1/auth/password/reset').send({ resetToken: body.resetToken, newPassword: 'short' }).expect(400);
      await t.http().post('/api/v1/auth/password/reset').send({ resetToken: body.resetToken, newPassword }).expect(204);
      await t.http().post('/api/v1/auth/password/reset').send({ resetToken: body.resetToken, newPassword }).expect(400); // single use

      await t.http().get('/api/v1/users/me').set('Authorization', `Bearer ${user.accessToken}`).expect(401);
      await t.http().post('/api/v1/auth/login').send({ email: user.email, password: STRONG_PASSWORD }).expect(401);
      await t.http().post('/api/v1/auth/login').send({ email: user.email, password: newPassword }).expect(200);
    });

    it('answers 202 for unknown emails without sending anything', async () => {
      const before = (await t.deliverMail()).length;
      await t.http().post('/api/v1/auth/password/forgot').send({ email: 'ghost@test.autohub.local' }).expect(202);
      expect((await t.deliverMail()).length).toBe(before);
    });
  });
});
