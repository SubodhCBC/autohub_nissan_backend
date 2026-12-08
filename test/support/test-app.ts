import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { generate } from 'otplib';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap/configure-app.js';
import { PasswordHasher } from '../../src/modules/auth/password/password-hasher.service.js';
import { REFRESH_COOKIE_NAME } from '../../src/modules/auth/refresh-cookie.js';
import { MailOutboxWorker } from '../../src/modules/mail/mail-outbox.worker.js';
import { MailTransport, type MailMessage } from '../../src/modules/mail/mail-transport.js';

if (existsSync('.env')) process.loadEnvFile('.env');

export const TRUSTED_ORIGIN = (process.env['CORS_ALLOWED_ORIGINS'] ?? '').split(',')[0]!.trim();
export const STRONG_PASSWORD = 'correct-horse-battery-staple-42';

/** Captures outgoing mail (the transport behind the outbox) so tests can read one-time codes. */
export class CapturingMailer extends MailTransport {
  readonly sent: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> {
    this.sent.push(message);
  }
  lastCodeFor(email: string): string {
    const message = [...this.sent].reverse().find((m) => m.to === email && /\b\d{6}\b/.test(m.text));
    const code = message?.text.match(/\b(\d{6})\b/)?.[1];
    if (!code) throw new Error(`No code emailed to ${email}`);
    return code;
  }
}

export type UserRoleName =
  | 'DEALER_APPLICANT'
  | 'DEALER_USER'
  | 'DEALER_ADMIN'
  | 'AUTOHUB_ADMIN'
  | 'NISSAN_JAPAN'
  | 'READONLY_AUDITOR';

export interface TestUser {
  id: string;
  email: string;
  password: string;
  role: UserRoleName;
  dealerId: string | null;
}

export interface SignedInUser extends TestUser {
  accessToken: string;
  refreshCookie: string;
  totpSecret: string;
  recoveryCodes: string[];
}

/**
 * Boots the real application (same pipeline as main.ts) against the local
 * database and Azurite. Fixtures are written through the OWNER connection,
 * which is the only way to bypass RLS — the app itself never can.
 */
export class TestApp {
  readonly mailer = new CapturingMailer();
  app!: NestExpressApplication;
  /** Owner connection (migration role) — fixtures and assertions only. */
  owner!: pg.Pool;

  async start(): Promise<this> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailTransport)
      .useValue(this.mailer)
      .compile();
    this.app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: ['error'] });
    configureApp(this.app);
    await this.app.init();

    this.owner = new pg.Pool({ connectionString: process.env['MIGRATION_DATABASE_URL'], max: 2 });
    await this.resetRateLimits();
    return this;
  }

  /** Every test request comes from 127.0.0.1, so budgets are reset between tests. */
  async resetRateLimits(): Promise<void> {
    await this.owner.query('DELETE FROM rate_limit_buckets');
  }

  async stop(): Promise<void> {
    await this.owner?.end();
    await this.app?.close();
  }

  http() {
    return request(this.app.getHttpServer());
  }

  /** Delivers every queued email now (normally the outbox worker polls every few seconds). */
  async deliverMail(): Promise<MailMessage[]> {
    await this.app.get(MailOutboxWorker).drain();
    return this.mailer.sent;
  }

  /** The latest 6-digit code emailed to `email`, after delivering the outbox. */
  async mailedCodeFor(email: string): Promise<string> {
    await this.deliverMail();
    return this.mailer.lastCodeFor(email);
  }

  async createDealer(status: 'APPROVED' | 'SUSPENDED' | 'PENDING_APPROVAL' = 'APPROVED'): Promise<string> {
    const id = randomUUID();
    await this.owner.query(
      'INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, $3, $4, now())',
      [id, `T-${id.slice(0, 8)}`, `Test Dealer ${id.slice(0, 8)}`, status],
    );
    return id;
  }

  /** An ACTIVE user with a password and no MFA yet. */
  async createUser(role: UserRoleName, dealerId: string | null = null): Promise<TestUser> {
    const id = randomUUID();
    const email = `${role.toLowerCase()}.${id.slice(0, 8)}@test.autohub.local`;
    const passwordHash = await this.app.get(PasswordHasher).hash(STRONG_PASSWORD);
    await this.owner.query(
      `INSERT INTO users (id, email, full_name, role, status, dealer_id, password_hash, updated_at)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, now())`,
      [id, email, `Test ${role}`, role, dealerId, passwordHash],
    );
    return { id, email, password: STRONG_PASSWORD, role, dealerId };
  }

  /** Runs the real sign-in flow: password → mandatory MFA enrolment → session. */
  async signIn(user: TestUser): Promise<SignedInUser> {
    const login = await this.http().post('/api/v1/auth/login').send({ email: user.email, password: user.password }).expect(200);
    const enrollment = await this.http()
      .post('/api/v1/auth/mfa/enrollment')
      .send({ challengeToken: login.body.challengeToken })
      .expect(200);
    const confirm = await this.http()
      .post('/api/v1/auth/mfa/enrollment/confirm')
      .send({ challengeToken: login.body.challengeToken, code: await generate({ secret: enrollment.body.secret }) })
      .expect(200);
    return {
      ...user,
      accessToken: confirm.body.accessToken,
      refreshCookie: refreshCookieFrom(confirm.headers['set-cookie']),
      totpSecret: enrollment.body.secret,
      recoveryCodes: confirm.body.recoveryCodes,
    };
  }
}

/** `ah_refresh=<value>` from a Set-Cookie header, ready for a Cookie header. */
export function refreshCookieFrom(setCookie: string | string[] | undefined): string {
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = cookies.find((cookie) => cookie.startsWith(`${REFRESH_COOKIE_NAME}=`) && !cookie.startsWith(`${REFRESH_COOKIE_NAME}=;`));
  if (!match) throw new Error('No refresh cookie was set');
  return match.split(';')[0]!;
}

/** A TOTP code for a future 30-second step (each accepted step must be newer than the last). */
export function totpForStep(secret: string, stepsAhead: number): Promise<string> {
  return generate({ secret, epoch: Math.floor(Date.now() / 1000) + stepsAhead * 30 });
}
