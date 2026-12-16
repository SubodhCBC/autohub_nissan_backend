import { Injectable } from '@nestjs/common';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { generateNumericCode, generateOpaqueToken } from '../../../common/crypto/random.js';
import { TokenHasher } from '../../../common/crypto/token-hasher.service.js';
import { AppConfig } from '../../../config/app-config.js';
import type { Tx } from '../../../database/database.service.js';
import type { AuthChallenge, ChallengePurpose } from '../../../generated/prisma/client.js';

const MINUTE = 60_000;

const TTL_MS: Record<ChallengePurpose, number> = {
  // Covers the emailed code plus a resend or two.
  MFA_VERIFY: 10 * MINUTE,
  MFA_ENROLL: 10 * MINUTE,
  PASSWORD_RESET_OTP: 10 * MINUTE,
  PASSWORD_RESET: 10 * MINUTE,
  LOGIN_OTP: 5 * MINUTE,
};

/** Wrong answers allowed per challenge before it is burnt. */
export const MAX_CHALLENGE_ATTEMPTS = 5;

/** Challenges answered with an emailed 6-digit code. */
export type OtpPurpose = Extract<ChallengePurpose, 'PASSWORD_RESET_OTP' | 'LOGIN_OTP'>;
type TokenChallengePurpose = Exclude<ChallengePurpose, OtpPurpose>;

/** What a new code replaces: the earlier codes of its flow and anything they led to. */
const SUPERSEDED_BY: Record<OtpPurpose, ChallengePurpose[]> = {
  PASSWORD_RESET_OTP: ['PASSWORD_RESET_OTP', 'PASSWORD_RESET'],
  LOGIN_OTP: ['LOGIN_OTP'],
};

export interface IssuedChallenge {
  readonly token: string;
  readonly expiresAt: Date;
}

export interface IssuedOtp {
  readonly code: string;
  readonly expiresAt: Date;
}

/**
 * Short-lived, single-use, attempt-limited challenges that bridge the steps of
 * a multi-step flow (password → emailed sign-in code, emailed code → new password).
 *
 * Only HMACs are stored. Opaque tokens are looked up by their HMAC; OTP codes
 * are bound to their challenge id, so equal codes never collide and a code is
 * only valid for the challenge that issued it. Sign-in and password-reset codes
 * use separate purposes and hash domains, so neither flow accepts the other's code.
 */
@Injectable()
export class ChallengesService {
  constructor(
    private readonly hasher: TokenHasher,
    private readonly config: AppConfig,
  ) {}

  async issueToken(tx: Tx, userId: string, purpose: TokenChallengePurpose): Promise<IssuedChallenge> {
    const token = generateOpaqueToken();
    const expiresAt = new Date(Date.now() + TTL_MS[purpose]);
    await tx.authChallenge.create({
      data: { userId, purpose, secretHash: this.hashToken(purpose, token), expiresAt },
    });
    return { token, expiresAt };
  }

  findActiveByToken(tx: Tx, purpose: TokenChallengePurpose, token: string): Promise<AuthChallenge | null> {
    return tx.authChallenge.findFirst({
      where: { secretHash: this.hashToken(purpose, token), purpose, ...this.activeFilter() },
    });
  }

  /** Issues a new emailed code and invalidates any earlier one of the same flow. */
  async issueOtp(tx: Tx, userId: string, purpose: OtpPurpose): Promise<IssuedOtp> {
    await this.invalidate(tx, userId, SUPERSEDED_BY[purpose]);
    const id = randomUUID();
    // TEMPORARY: DEV_FIXED_OTP (refused in production) until Azure mail is available.
    const code = this.config.auth.devFixedOtp ?? generateNumericCode(6);
    const expiresAt = new Date(Date.now() + TTL_MS[purpose]);
    await tx.authChallenge.create({
      data: { id, userId, purpose, secretHash: this.hashOtp(purpose, id, code), expiresAt },
    });
    return { code, expiresAt };
  }

  findActiveOtp(tx: Tx, userId: string, purpose: OtpPurpose): Promise<AuthChallenge | null> {
    return tx.authChallenge.findFirst({
      where: { userId, purpose, ...this.activeFilter() },
      orderBy: { createdAt: 'desc' },
    });
  }

  otpMatches(challenge: AuthChallenge, code: string): boolean {
    if (challenge.purpose !== 'PASSWORD_RESET_OTP' && challenge.purpose !== 'LOGIN_OTP') return false;
    const expected = Buffer.from(challenge.secretHash, 'hex');
    const actual = Buffer.from(this.hashOtp(challenge.purpose, challenge.id, code), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async lastOtpIssuedAt(tx: Tx, userId: string, purpose: OtpPurpose): Promise<Date | null> {
    const latest = await tx.authChallenge.findFirst({
      where: { userId, purpose },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return latest?.createdAt ?? null;
  }

  /** Wrong codes entered for this account's emailed codes since `since` (across every code issued). */
  async otpFailuresSince(tx: Tx, userId: string, purpose: OtpPurpose, since: Date): Promise<number> {
    const { _sum } = await tx.authChallenge.aggregate({
      where: { userId, purpose, createdAt: { gte: since } },
      _sum: { attempts: true },
    });
    return _sum.attempts ?? 0;
  }

  /** Counts a wrong answer; burns the challenge once the attempt budget is spent. */
  async registerFailedAttempt(tx: Tx, challenge: AuthChallenge): Promise<void> {
    // Atomic increment: concurrent wrong answers are all counted.
    const { attempts } = await tx.authChallenge.update({
      where: { id: challenge.id },
      data: { attempts: { increment: 1 } },
      select: { attempts: true },
    });
    if (attempts >= MAX_CHALLENGE_ATTEMPTS) {
      await tx.authChallenge.updateMany({ where: { id: challenge.id, consumedAt: null }, data: { consumedAt: new Date() } });
    }
  }

  /** Marks the challenge used. Returns false if it was already used or expired (race-safe). */
  async consume(tx: Tx, challengeId: string): Promise<boolean> {
    const { count } = await tx.authChallenge.updateMany({
      where: { id: challengeId, ...this.activeFilter() },
      data: { consumedAt: new Date() },
    });
    return count === 1;
  }

  async invalidate(tx: Tx, userId: string, purposes: ChallengePurpose[]): Promise<void> {
    await tx.authChallenge.updateMany({
      where: { userId, purpose: { in: purposes }, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }

  private activeFilter() {
    return { consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: MAX_CHALLENGE_ATTEMPTS } };
  }

  private hashToken(purpose: TokenChallengePurpose, token: string): string {
    return this.hasher.hash('challenge-token', `${purpose}:${token}`);
  }

  private hashOtp(purpose: OtpPurpose, challengeId: string, code: string): string {
    return this.hasher.hash(purpose === 'LOGIN_OTP' ? 'login-otp' : 'password-reset-otp', `${challengeId}:${code}`);
  }
}
