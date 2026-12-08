import { Injectable } from '@nestjs/common';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { generateNumericCode, generateOpaqueToken } from '../../../common/crypto/random.js';
import { TokenHasher } from '../../../common/crypto/token-hasher.service.js';
import type { Tx } from '../../../database/database.service.js';
import type { AuthChallenge, ChallengePurpose } from '../../../generated/prisma/client.js';

const MINUTE = 60_000;

const TTL_MS: Record<ChallengePurpose, number> = {
  MFA_VERIFY: 5 * MINUTE,
  MFA_ENROLL: 10 * MINUTE,
  PASSWORD_RESET_OTP: 10 * MINUTE,
  PASSWORD_RESET: 10 * MINUTE,
};

/** Wrong answers allowed per challenge before it is burnt. */
export const MAX_CHALLENGE_ATTEMPTS = 5;

type TokenChallengePurpose = Exclude<ChallengePurpose, 'PASSWORD_RESET_OTP'>;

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
 * a multi-step flow (password → MFA, OTP → new password).
 *
 * Only HMACs are stored. Opaque tokens are looked up by their HMAC; OTP codes
 * are bound to their challenge id, so equal codes never collide and a code is
 * only valid for the challenge that issued it.
 */
@Injectable()
export class ChallengesService {
  constructor(private readonly hasher: TokenHasher) {}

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

  /** Issues a new emailed code and invalidates any earlier one. */
  async issueOtp(tx: Tx, userId: string): Promise<IssuedOtp> {
    await this.invalidate(tx, userId, ['PASSWORD_RESET_OTP', 'PASSWORD_RESET']);
    const id = randomUUID();
    const code = generateNumericCode(6);
    const expiresAt = new Date(Date.now() + TTL_MS.PASSWORD_RESET_OTP);
    await tx.authChallenge.create({
      data: { id, userId, purpose: 'PASSWORD_RESET_OTP', secretHash: this.hashOtp(id, code), expiresAt },
    });
    return { code, expiresAt };
  }

  findActiveOtp(tx: Tx, userId: string): Promise<AuthChallenge | null> {
    return tx.authChallenge.findFirst({
      where: { userId, purpose: 'PASSWORD_RESET_OTP', ...this.activeFilter() },
      orderBy: { createdAt: 'desc' },
    });
  }

  otpMatches(challenge: AuthChallenge, code: string): boolean {
    const expected = Buffer.from(challenge.secretHash, 'hex');
    const actual = Buffer.from(this.hashOtp(challenge.id, code), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async lastOtpIssuedAt(tx: Tx, userId: string): Promise<Date | null> {
    const latest = await tx.authChallenge.findFirst({
      where: { userId, purpose: 'PASSWORD_RESET_OTP' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return latest?.createdAt ?? null;
  }

  /** Wrong codes entered for this account's emailed codes since `since` (across every code issued). */
  async otpFailuresSince(tx: Tx, userId: string, since: Date): Promise<number> {
    const { _sum } = await tx.authChallenge.aggregate({
      where: { userId, purpose: 'PASSWORD_RESET_OTP', createdAt: { gte: since } },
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

  private hashOtp(challengeId: string, code: string): string {
    return this.hasher.hash('password-reset-otp', `${challengeId}:${code}`);
  }
}
