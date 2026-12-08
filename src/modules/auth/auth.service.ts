import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import type { IssuedRefreshToken } from '../sessions/sessions.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { toCurrentUserResponse, type CurrentUserResponse } from '../users/user.response.js';
import { UsersRepository, type UserForSignIn } from '../users/users.repository.js';
import { ChallengesService } from './challenges/challenges.service.js';
import { MfaService, type MfaEnrollment, type MfaMethod } from './mfa/mfa.service.js';
import { PasswordHasher } from './password/password-hasher.service.js';
import { passwordPolicyViolations } from './password/password-policy.js';
import { signInBlockReason } from './sign-in-eligibility.js';
import { SignInThrottle } from './sign-in-throttle.service.js';
import { AccessTokenService } from './tokens/access-token.service.js';

/**
 * Consecutive failures (password or MFA) from ALL clients before the account
 * itself is locked. A single client is blocked much earlier, after
 * MAX_FAILURES_PER_CLIENT (see SignInThrottle), so one attacker cannot lock
 * the real user out.
 */
export const MAX_FAILED_SIGN_INS = 20;
export const LOCKOUT_DURATION_MS = 15 * 60_000;

/** One message for every sign-in failure: unknown email, wrong password, locked, suspended. */
const INVALID_CREDENTIALS = 'Invalid email or password';
const INVALID_CHALLENGE = 'Invalid or expired verification code';
const INVALID_SESSION = 'Session expired. Please sign in again.';

export type LoginResult = {
  /** MFA is mandatory: a password alone never yields a session. */
  readonly next: 'MFA_VERIFY' | 'MFA_ENROLL';
  readonly challengeToken: string;
  readonly challengeExpiresAt: Date;
};

export interface AuthenticatedSession {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresIn: number;
  /** Set as an HttpOnly cookie by the controller — never sent in a response body. */
  readonly refreshToken: IssuedRefreshToken;
  readonly user: CurrentUserResponse;
}

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };
const failed = { ok: false } as const;
const succeeded = <T>(value: T): Outcome<T> => ({ ok: true, value });

/**
 * Sign-in orchestration: password → MFA (verify or mandatory enrolment) →
 * session, plus refresh, logout and password change.
 *
 * Failure paths return an `Outcome` instead of throwing inside the transaction,
 * so failure counters, lockouts and audit entries are COMMITTED before the
 * client receives its generic error.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
    private readonly sessions: SessionsService,
    private readonly challenges: ChallengesService,
    private readonly mfa: MfaService,
    private readonly passwords: PasswordHasher,
    private readonly accessTokens: AccessTokenService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly throttle: SignInThrottle,
  ) {}

  async login(email: string, password: string): Promise<LoginResult> {
    const user = await this.db.asSystem((tx) => this.users.findForSignInByEmail(tx, email));
    // Always hash, even for unknown emails, so timing reveals nothing.
    const passwordValid = await this.passwords.verify(password, user?.passwordHash ?? null);

    const outcome = await this.db.asSystem(async (tx): Promise<Outcome<LoginResult>> => {
      if (!user) {
        await this.audit.record(tx, { action: AuditAction.LoginFailed, outcome: 'FAILURE', actor: null, metadata: { reason: 'unknown_account' } });
        return failed;
      }
      // Serialise concurrent attempts on this account and decide on FRESH lock
      // state: parallel requests cannot all slip past the failure budget.
      const lockState = await this.users.lockForSignIn(tx, user.id);
      if (!lockState) return failed;
      if (this.isLocked(lockState)) {
        await this.recordFailure(tx, user, 'account_locked', { countAttempt: false });
        return failed;
      }
      if (await this.throttle.isBlocked(tx, user.id)) {
        await this.recordFailure(tx, user, 'client_blocked', { countAttempt: false });
        return failed;
      }
      if (!passwordValid) {
        await this.recordFailure(tx, user, 'invalid_password');
        return failed;
      }
      const blocked = signInBlockReason(user);
      if (blocked) {
        await this.recordFailure(tx, user, blocked, { countAttempt: false });
        return failed;
      }

      if (user.passwordHash && this.passwords.needsRehash(user.passwordHash)) {
        await this.users.rehashPassword(tx, user.id, await this.passwords.hash(password));
      }

      const next = user.mfaEnabledAt ? 'MFA_VERIFY' : 'MFA_ENROLL';
      const challenge = await this.challenges.issueToken(tx, user.id, next);
      return succeeded({ next, challengeToken: challenge.token, challengeExpiresAt: challenge.expiresAt });
    });

    if (!outcome.ok) throw new UnauthorizedException(INVALID_CREDENTIALS);
    return outcome.value;
  }

  async verifyMfa(challengeToken: string, code: string): Promise<AuthenticatedSession> {
    const outcome = await this.db.asSystem(async (tx): Promise<Outcome<AuthenticatedSession>> => {
      const challenge = await this.challenges.findActiveByToken(tx, 'MFA_VERIFY', challengeToken);
      const user = challenge && (await this.users.findForSignInById(tx, challenge.userId));
      if (!challenge || !user || signInBlockReason(user)) return failed;
      const lockState = await this.users.lockForSignIn(tx, user.id);
      if (!lockState || this.isLocked(lockState) || (await this.throttle.isBlocked(tx, user.id))) return failed;

      const method = await this.mfa.verify(tx, user, code);
      if (!method) {
        await this.challenges.registerFailedAttempt(tx, challenge);
        await this.recordFailure(tx, user, 'invalid_mfa_code', { action: AuditAction.MfaFailed });
        return failed;
      }
      if (!(await this.challenges.consume(tx, challenge.id))) return failed;

      if (method === 'recovery-code') {
        await this.audit.record(tx, { action: AuditAction.RecoveryCodeUsed, outcome: 'SUCCESS', actor: this.actorOf(user) });
      }
      return succeeded(await this.openSession(tx, user, method));
    });

    if (!outcome.ok) throw new UnauthorizedException(INVALID_CHALLENGE);
    return outcome.value;
  }

  /** Step 1 of mandatory enrolment: returns a new TOTP secret for the authenticator app. */
  async beginMfaEnrollment(challengeToken: string): Promise<MfaEnrollment> {
    const enrollment = await this.db.asSystem(async (tx) => {
      const challenge = await this.challenges.findActiveByToken(tx, 'MFA_ENROLL', challengeToken);
      const user = challenge && (await this.users.findForSignInById(tx, challenge.userId));
      if (!user || this.isLocked(user) || signInBlockReason(user)) return null;
      return this.mfa.beginEnrollment(tx, user);
    });
    if (!enrollment) throw new UnauthorizedException(INVALID_CHALLENGE);
    return enrollment;
  }

  /** Step 2: confirms the first code, enables MFA and signs the user in. */
  async confirmMfaEnrollment(
    challengeToken: string,
    code: string,
  ): Promise<AuthenticatedSession & { readonly recoveryCodes: string[] }> {
    const outcome = await this.db.asSystem(async (tx) => {
      const challenge = await this.challenges.findActiveByToken(tx, 'MFA_ENROLL', challengeToken);
      const user = challenge && (await this.users.findForSignInById(tx, challenge.userId));
      if (!challenge || !user || this.isLocked(user) || signInBlockReason(user)) return failed;

      const recoveryCodes = await this.mfa.confirmEnrollment(tx, user, code);
      if (!recoveryCodes) {
        await this.challenges.registerFailedAttempt(tx, challenge);
        return failed;
      }
      if (!(await this.challenges.consume(tx, challenge.id))) return failed;

      await this.audit.record(tx, { action: AuditAction.MfaEnrolled, outcome: 'SUCCESS', actor: this.actorOf(user) });
      // First-login enrolment is trust-on-first-use. Telling the owner at once
      // means an attacker who enrolled their own authenticator is noticed.
      await this.mail.enqueue(tx, {
        to: user.email,
        subject: 'Two-step verification enabled on your AutoHub account',
        text:
          'Two-step verification was just enabled on your AutoHub account.\n\n' +
          'If this was not you, contact your AutoHub administrator immediately.',
      });
      return succeeded({ ...(await this.openSession(tx, user, 'totp')), recoveryCodes });
    });

    if (!outcome.ok) throw new UnauthorizedException(INVALID_CHALLENGE);
    return outcome.value;
  }

  async refresh(refreshToken: string): Promise<AuthenticatedSession> {
    const outcome = await this.db.asSystem(async (tx): Promise<Outcome<AuthenticatedSession>> => {
      const rotation = await this.sessions.rotate(tx, refreshToken);
      if (rotation.kind === 'reused') {
        // A consumed token came back: it was copied. The session is already revoked.
        await this.audit.record(tx, {
          action: AuditAction.RefreshTokenReused,
          outcome: 'DENIED',
          actor: null,
          target: { type: 'session', id: rotation.sessionId },
          metadata: { userId: rotation.userId },
        });
        return failed;
      }
      if (rotation.kind === 'invalid') return failed;

      const user = await this.users.findForSignInById(tx, rotation.userId);
      if (!user || signInBlockReason(user)) {
        await this.sessions.revoke(tx, rotation.sessionId, 'user_suspended');
        return failed;
      }
      return succeeded(await this.buildSession(tx, user, rotation.sessionId, rotation.refreshToken));
    });

    if (!outcome.ok) throw new UnauthorizedException(INVALID_SESSION);
    return outcome.value;
  }

  /** Ends the session behind a refresh token. Idempotent: unknown tokens are ignored. */
  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    await this.db.asSystem(async (tx) => {
      const session = await this.sessions.revokeByRefreshToken(tx, refreshToken, 'logout');
      if (session) {
        await this.audit.record(tx, {
          action: AuditAction.Logout,
          outcome: 'SUCCESS',
          actor: null,
          target: { type: 'session', id: session.id },
          metadata: { userId: session.userId },
        });
      }
    });
  }

  /** Signs the current user out on every device. */
  async logoutEverywhere(): Promise<void> {
    const principal = this.requirePrincipal();
    await this.db.asSystem(async (tx) => {
      const revoked = await this.sessions.revokeAllForUser(tx, principal.userId, 'logout_all');
      await this.audit.record(tx, { action: AuditAction.LogoutAll, outcome: 'SUCCESS', metadata: { revoked } });
    });
  }

  /** Changes the password and signs out every OTHER session. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const principal = this.requirePrincipal();
    const user = await this.db.asSystem((tx) => this.users.findForSignInById(tx, principal.userId));
    if (!user) throw new UnauthorizedException(INVALID_SESSION);

    if (!(await this.passwords.verify(currentPassword, user.passwordHash))) {
      throw new BadRequestException('Current password is incorrect');
    }
    const problems = passwordPolicyViolations(newPassword, user);
    if (problems.length > 0) throw new BadRequestException(problems);
    if (await this.passwords.verify(newPassword, user.passwordHash)) {
      throw new BadRequestException('New password must be different from the current password');
    }

    const passwordHash = await this.passwords.hash(newPassword);
    await this.db.asSystem(async (tx) => {
      await this.users.setPassword(tx, user.id, passwordHash);
      await this.sessions.revokeAllForUser(tx, user.id, 'password_changed', { exceptSessionId: principal.sessionId });
      await this.audit.record(tx, { action: AuditAction.PasswordChanged, outcome: 'SUCCESS' });
    });
  }

  // --- internals ---------------------------------------------------------------

  private async openSession(tx: Tx, user: UserForSignIn, mfaMethod: MfaMethod): Promise<AuthenticatedSession> {
    const context = RequestContext.current();
    await this.users.recordSuccessfulSignIn(tx, user.id);
    const { sessionId, refreshToken } = await this.sessions.start(tx, user.id, {
      ipAddress: context?.clientIp ?? null,
      userAgent: context?.userAgent ?? null,
    });
    await this.audit.record(tx, {
      action: AuditAction.LoginSucceeded,
      outcome: 'SUCCESS',
      actor: this.actorOf(user),
      target: { type: 'session', id: sessionId },
      metadata: { mfaMethod },
    });
    return this.buildSession(tx, user, sessionId, refreshToken);
  }

  private async buildSession(
    tx: Tx,
    user: UserForSignIn,
    sessionId: string,
    refreshToken: IssuedRefreshToken,
  ): Promise<AuthenticatedSession> {
    const access = await this.accessTokens.issue({ userId: user.id, sessionId });
    const profile = await this.users.findById(tx, user.id);
    if (!profile) throw new UnauthorizedException(INVALID_SESSION);
    return {
      accessToken: access.token,
      tokenType: 'Bearer',
      expiresIn: access.expiresIn,
      refreshToken,
      user: toCurrentUserResponse(profile),
    };
  }

  /**
   * Counts a failed attempt: blocks this client for this account after
   * MAX_FAILURES_PER_CLIENT, and locks the account itself after
   * MAX_FAILED_SIGN_INS failures from all clients together.
   */
  private async recordFailure(
    tx: Tx,
    user: UserForSignIn,
    reason: string,
    options: { countAttempt?: boolean; action?: typeof AuditAction.LoginFailed | typeof AuditAction.MfaFailed } = {},
  ): Promise<void> {
    const actor = this.actorOf(user);
    await this.audit.record(tx, {
      action: options.action ?? AuditAction.LoginFailed,
      outcome: 'FAILURE',
      actor,
      metadata: { reason },
    });
    if (options.countAttempt === false) return;

    if (await this.throttle.registerFailure(tx, user.id)) {
      await this.audit.record(tx, { action: AuditAction.SignInClientBlocked, outcome: 'SUCCESS', actor });
    }
    const failures = await this.users.recordFailedSignIn(tx, user.id);
    if (failures >= MAX_FAILED_SIGN_INS) {
      const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
      await this.users.lockUntil(tx, user.id, lockedUntil);
      await this.challenges.invalidate(tx, user.id, ['MFA_VERIFY', 'MFA_ENROLL']);
      await this.audit.record(tx, {
        action: AuditAction.AccountLocked,
        outcome: 'SUCCESS',
        actor,
        metadata: { lockedUntil: lockedUntil.toISOString() },
      });
    }
  }

  private isLocked(user: { readonly lockedUntil: Date | null }): boolean {
    return user.lockedUntil !== null && user.lockedUntil > new Date();
  }

  private actorOf(user: UserForSignIn) {
    return { userId: user.id, role: user.role };
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('AuthService requires an authenticated principal');
    return principal;
  }
}
