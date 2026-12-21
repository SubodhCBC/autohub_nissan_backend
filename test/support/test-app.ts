import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap/configure-app.js';
import { PasswordHasher } from '../../src/modules/auth/password/password-hasher.service.js';
import { REFRESH_COOKIE_NAME } from '../../src/modules/auth/refresh-cookie.js';
import { FieldEncryption } from '../../src/common/crypto/field-encryption.service.js';
import { DatabaseService } from '../../src/database/database.service.js';
import { MailOutboxWorker } from '../../src/modules/mail/mail-outbox.worker.js';
import { outboxAad } from '../../src/modules/mail/mail.service.js';
import { MailTransport, type MailMessage } from '../../src/modules/mail/mail-transport.js';
import { AiClient } from '../../src/modules/vehicle-import/csv/ai-client.js';
import type { z } from 'zod';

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

/**
 * Stands in for the AI provider so no test calls an outside service. Translations come from
 * `translations` (else "EN:<text>"); column matching from `columns` (header → field and headerEn).
 * `failing` makes every call fail, as an outage would.
 */
export class FakeAiClient {
  enabled = true;
  failing = false;
  readonly calls: string[] = [];
  readonly translations = new Map<string, string>();
  readonly columns = new Map<string, { field: string | null; confidence: number; headerEn: string }>();

  async json<T>(task: string, _system: string, user: unknown, schema: z.ZodType<T>): Promise<T> {
    this.calls.push(task);
    if (this.failing) throw new Error('AI provider answered 503');
    const input = user as {
      items?: { i: number; ja: string }[];
      columns?: { index: number; header: string }[];
    };
    const answer = task === 'column-match'
      ? {
          columns: (input.columns ?? []).map((c) => ({
            index: c.index,
            ...(this.columns.get(c.header) ?? { field: null, confidence: 0, headerEn: `EN:${c.header}` }),
          })),
        }
      : { items: (input.items ?? []).map((item) => ({ i: item.i, en: this.translations.get(item.ja) ?? `EN:${item.ja}` })) };
    return schema.parse(answer);
  }
}

export type UserRoleName =
  | 'DEALER'
  | 'AUTOHUB_ADMIN'
  | 'HEIWA_AUTO'
  | 'READONLY_AUDITOR'
  | 'NISSAN_FINANCIAL_SERVICES'
  | 'NISSAN_NZ';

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
}

/**
 * Boots the real application (same pipeline as main.ts) against the local
 * database and Azurite. Fixtures are written through the OWNER connection,
 * which is the only way to bypass RLS — the app itself never can.
 */
export class TestApp {
  readonly mailer = new CapturingMailer();
  readonly ai = new FakeAiClient();
  app!: NestExpressApplication;
  /** Owner connection (migration role) — fixtures and assertions only. */
  owner!: pg.Pool;

  async start(): Promise<this> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailTransport)
      .useValue(this.mailer)
      .overrideProvider(AiClient)
      .useValue(this.ai)
      .compile();
    this.app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: ['error'] });
    configureApp(this.app);
    await this.app.init();

    this.owner = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 2 });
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

  /** The database clock, for `queuedMailSince` cut-offs that a skewed local clock cannot break. */
  async dbNow(): Promise<Date> {
    return (await this.owner.query<{ now: Date }>('SELECT now() AS now')).rows[0]!.now;
  }

  /**
   * Every message queued since `since`, read from the outbox itself (decrypted), whether or not it
   * was delivered yet. E2E files run in parallel and each has a worker draining the shared outbox,
   * so a message may be delivered by another file's worker and never reach this file's mailer.
   */
  async queuedMailSince(since: Date): Promise<MailMessage[]> {
    const encryption = this.app.get(FieldEncryption);
    const rows = await this.app
      .get(DatabaseService)
      .asSystem((tx) =>
        tx.mailOutbox.findMany({ where: { createdAt: { gte: since } }, select: { id: true, payloadCiphertext: true } }),
      );
    return rows.map((row) => JSON.parse(encryption.decrypt(row.payloadCiphertext, outboxAad(row.id))) as MailMessage);
  }

  /**
   * The latest 6-digit code emailed to `email`. Read from the outbox (see queuedMailSince), so it
   * does not matter which e2e file's worker delivered it; the outbox is drained first as before.
   */
  async mailedCodeFor(email: string): Promise<string> {
    await this.deliverMail();
    const encryption = this.app.get(FieldEncryption);
    const rows = await this.app.get(DatabaseService).asSystem((tx) =>
      tx.mailOutbox.findMany({
        where: { createdAt: { gte: new Date(Date.now() - 60 * 60_000) } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, payloadCiphertext: true },
      }),
    );
    for (const row of rows) {
      const message = JSON.parse(encryption.decrypt(row.payloadCiphertext, outboxAad(row.id))) as MailMessage;
      const code = message.to === email ? message.text.match(/\b(\d{6})\b/)?.[1] : undefined;
      if (code) return code;
    }
    return this.mailer.lastCodeFor(email);
  }

  async createDealer(
    status: 'APPROVED' | 'SUSPENDED' | 'PENDING_APPROVAL' | 'RETURNED_FOR_INFO' | 'REJECTED' = 'APPROVED',
  ): Promise<string> {
    const id = randomUUID();
    await this.owner.query(
      'INSERT INTO dealers (id, dealer_code, legal_name, status, updated_at) VALUES ($1, $2, $3, $4, now())',
      [id, `T-${id.slice(0, 8)}`, `Test Dealer ${id.slice(0, 8)}`, status],
    );
    return id;
  }

  /** An ACTIVE user with a password. */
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

  /** Password step only: emails a sign-in code and returns the pending sign-in's challenge token. */
  async startSignIn(user: TestUser): Promise<string> {
    const login = await this.http().post('/api/v1/auth/login').send({ email: user.email, password: user.password }).expect(200);
    return login.body.challengeToken as string;
  }

  /** Runs the real sign-in flow: password → code emailed → code verified → session. */
  async signIn(user: TestUser): Promise<SignedInUser> {
    const challengeToken = await this.startSignIn(user);
    const verified = await this.http()
      .post('/api/v1/auth/login/verify')
      .send({ challengeToken, code: await this.mailedCodeFor(user.email) })
      .expect(200);
    return {
      ...user,
      accessToken: verified.body.accessToken,
      refreshCookie: refreshCookieFrom(verified.headers['set-cookie']),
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
