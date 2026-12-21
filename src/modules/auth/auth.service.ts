import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import type { IssuedRefreshToken } from '../sessions/sessions.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import {
  toCurrentUserResponse,
  type CurrentUserResponse,
} from '../users/user.response.js';
import {
  UsersRepository,
  type UserForSignIn,
} from '../users/users.repository.js';
import { ChallengesService } from './challenges/challenges.service.js';
import { PasswordHasher } from './password/password-hasher.service.js';
import { passwordPolicyViolations } from './password/password-policy.js';
import {
  signInBlockReason,
  suspendedSignInMessage,
} from './sign-in-eligibility.js';
import { SignInThrottle } from './sign-in-throttle.service.js';
import { AccessTokenService } from './tokens/access-token.service.js';

/**
 * Consecutive failures (password or sign-in code) from ALL clients before the
 * account itself is locked. A single client is blocked much earlier, after
 * MAX_FAILURES_PER_CLIENT (see SignInThrottle), so one attacker cannot lock
 * the real user out.
 */
export const MAX_FAILED_SIGN_INS = 20;
export const LOCKOUT_DURATION_MS = 15 * 60_000;
/** One emailed sign-in code per minute per account (prevents mail bombing). */
export const LOGIN_CODE_RESEND_COOLDOWN_MS = 60_000;

/**
 * One message for every sign-in failure: unknown email, wrong password, locked. The exception is a
 * suspended account or dealership with the CORRECT password: 403 with a message saying so.
 */
const INVALID_CREDENTIALS = 'Invalid email or password';
const INVALID_CHALLENGE = 'Invalid or expired verification code';
const INVALID_SESSION = 'Session expired. Please sign in again.';

export type LoginResult = {
  /** A password alone never yields a session: a code is emailed on every sign-in. */
  readonly next: 'OTP_VERIFY';
  readonly challengeToken: string;
  /** Until when a code (the first or a resent one) can be entered for this sign-in. */
  readonly challengeExpiresAt: Date;
  /** Until when the code just emailed is valid. */
  readonly codeExpiresAt: Date;
};

export type LoginCodeResent = {
  readonly codeExpiresAt: Date;
};

export interface AuthenticatedSession {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresIn: number;
  /** Set as an HttpOnly cookie by the controller — never sent in a response body. */
  readonly refreshToken: IssuedRefreshToken;
  readonly user: CurrentUserResponse;
}

type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  /** `blockedMessage`: the password was right but the account cannot sign in (sent as 403). */
  | { readonly ok: false; readonly blockedMessage?: string };
const failed = { ok: false } as const;
const succeeded = <T>(value: T): Outcome<T> => ({ ok: true, value });

/**
 * Sign-in orchestration: password → 6-digit code emailed on every sign-in →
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
    private readonly passwords: PasswordHasher,
    private readonly accessTokens: AccessTokenService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly throttle: SignInThrottle,
  ) {}

  async login(email: string, password: string): Promise<LoginResult> {
    const user = await this.db.asSystem((tx) =>
      this.users.findForSignInByEmail(tx, email),
    );
    // Always hash, even for unknown emails, so timing reveals nothing.
    const passwordValid = await this.passwords.verify(
      password,
      user?.passwordHash ?? null,
    );

    const outcome = await this.db.asSystem(
      async (tx): Promise<Outcome<LoginResult>> => {
        if (!user) {
          await this.audit.record(tx, {
            action: AuditAction.LoginFailed,
            outcome: 'FAILURE',
            actor: null,
            metadata: { reason: 'unknown_account' },
          });
          return failed;
        }
        // Serialise concurrent attempts on this account and decide on FRESH lock
        // state: parallel requests cannot all slip past the failure budget.
        const lockState = await this.users.lockForSignIn(tx, user.id);
        if (!lockState) return failed;
        if (this.isLocked(lockState)) {
          await this.recordFailure(tx, user, 'account_locked', {
            countAttempt: false,
          });
          return failed;
        }
        if (await this.throttle.isBlocked(tx, user.id)) {
          await this.recordFailure(tx, user, 'client_blocked', {
            countAttempt: false,
          });
          return failed;
        }
        if (!passwordValid) {
          await this.recordFailure(tx, user, 'invalid_password');
          return failed;
        }
        const blocked = signInBlockReason(user);
        if (blocked) {
          await this.recordFailure(tx, user, blocked, { countAttempt: false });
          const blockedMessage = suspendedSignInMessage(user);
          return blockedMessage ? { ok: false, blockedMessage } : failed;
        }

        if (
          user.passwordHash &&
          this.passwords.needsRehash(user.passwordHash)
        ) {
          await this.users.rehashPassword(
            tx,
            user.id,
            await this.passwords.hash(password),
          );
        }

        // A new sign-in replaces any earlier pending one for this account.
        await this.challenges.invalidate(tx, user.id, [
          'MFA_VERIFY',
          'LOGIN_OTP',
        ]);
        const challenge = await this.challenges.issueToken(
          tx,
          user.id,
          'MFA_VERIFY',
        );
        const codeExpiresAt = await this.sendLoginCode(tx, user);
        return succeeded({
          next: 'OTP_VERIFY',
          challengeToken: challenge.token,
          challengeExpiresAt: challenge.expiresAt,
          codeExpiresAt,
        });
      },
    );

    if (!outcome.ok) {
      if (outcome.blockedMessage)
        throw new ForbiddenException(outcome.blockedMessage);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    return outcome.value;
  }

  /** Step 2: the 6-digit code emailed at sign-in. A correct code opens the session. */
  async verifyLoginCode(
    challengeToken: string,
    code: string,
  ): Promise<AuthenticatedSession> {
    const outcome = await this.db.asSystem(
      async (tx): Promise<Outcome<AuthenticatedSession>> => {
        const challenge = await this.challenges.findActiveByToken(
          tx,
          'MFA_VERIFY',
          challengeToken,
        );
        const user =
          challenge &&
          (await this.users.findForSignInById(tx, challenge.userId));
        if (!challenge || !user || signInBlockReason(user)) return failed;
        const lockState = await this.users.lockForSignIn(tx, user.id);
        if (
          !lockState ||
          this.isLocked(lockState) ||
          (await this.throttle.isBlocked(tx, user.id))
        )
          return failed;

        // Expired or burnt code: nothing was guessed, so nothing is counted. The user can resend.
        const otp = await this.challenges.findActiveOtp(
          tx,
          user.id,
          'LOGIN_OTP',
        );
        if (!otp) return failed;

        if (!this.challenges.otpMatches(otp, code)) {
          await this.challenges.registerFailedAttempt(tx, otp);
          // The sign-in itself also has a budget, so resending cannot buy more guesses.
          await this.challenges.registerFailedAttempt(tx, challenge);
          await this.recordFailure(tx, user, 'invalid_login_code', {
            action: AuditAction.MfaFailed,
          });
          return failed;
        }
        if (!(await this.challenges.consume(tx, otp.id))) return failed;
        if (!(await this.challenges.consume(tx, challenge.id))) return failed;

        return succeeded(await this.openSession(tx, user));
      },
    );

    if (!outcome.ok) throw new UnauthorizedException(INVALID_CHALLENGE);
    return outcome.value;
  }

  /** Emails a fresh sign-in code for a pending sign-in (at most one per minute). */
  async resendLoginCode(challengeToken: string): Promise<LoginCodeResent> {
    const result = await this.db.asSystem(async (tx) => {
      const challenge = await this.challenges.findActiveByToken(
        tx,
        'MFA_VERIFY',
        challengeToken,
      );
      const user =
        challenge && (await this.users.findForSignInById(tx, challenge.userId));
      if (!user || this.isLocked(user) || signInBlockReason(user)) return null;

      const lastIssuedAt = await this.challenges.lastOtpIssuedAt(
        tx,
        user.id,
        'LOGIN_OTP',
      );
      const waitMs = lastIssuedAt
        ? LOGIN_CODE_RESEND_COOLDOWN_MS - (Date.now() - lastIssuedAt.getTime())
        : 0;
      if (waitMs > 0) return { retryAfterSeconds: Math.ceil(waitMs / 1000) };

      return { codeExpiresAt: await this.sendLoginCode(tx, user) };
    });

    if (!result) throw new UnauthorizedException(INVALID_CHALLENGE);
    if ('retryAfterSeconds' in result) {
      throw new HttpException(
        `Please wait ${result.retryAfterSeconds} seconds before requesting another code`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return result;
  }

  async refresh(refreshToken: string): Promise<AuthenticatedSession> {
    const outcome = await this.db.asSystem(
      async (tx): Promise<Outcome<AuthenticatedSession>> => {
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
        return succeeded(
          await this.buildSession(
            tx,
            user,
            rotation.sessionId,
            rotation.refreshToken,
          ),
        );
      },
    );

    if (!outcome.ok) throw new UnauthorizedException(INVALID_SESSION);
    return outcome.value;
  }

  /** Ends the session behind a refresh token. Idempotent: unknown tokens are ignored. */
  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    await this.db.asSystem(async (tx) => {
      const session = await this.sessions.revokeByRefreshToken(
        tx,
        refreshToken,
        'logout',
      );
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
      const revoked = await this.sessions.revokeAllForUser(
        tx,
        principal.userId,
        'logout_all',
      );
      await this.audit.record(tx, {
        action: AuditAction.LogoutAll,
        outcome: 'SUCCESS',
        metadata: { revoked },
      });
    });
  }

  /** Changes the password and signs out every OTHER session. */
  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const principal = this.requirePrincipal();
    const user = await this.db.asSystem((tx) =>
      this.users.findForSignInById(tx, principal.userId),
    );
    if (!user) throw new UnauthorizedException(INVALID_SESSION);

    if (!(await this.passwords.verify(currentPassword, user.passwordHash))) {
      throw new BadRequestException('Current password is incorrect');
    }
    const problems = passwordPolicyViolations(newPassword, user);
    if (problems.length > 0) throw new BadRequestException(problems);
    if (await this.passwords.verify(newPassword, user.passwordHash)) {
      throw new BadRequestException(
        'New password must be different from the current password',
      );
    }

    const passwordHash = await this.passwords.hash(newPassword);
    await this.db.asSystem(async (tx) => {
      await this.users.setPassword(tx, user.id, passwordHash);
      await this.sessions.revokeAllForUser(tx, user.id, 'password_changed', {
        exceptSessionId: principal.sessionId,
      });
      await this.audit.record(tx, {
        action: AuditAction.PasswordChanged,
        outcome: 'SUCCESS',
      });
    });
  }

  // --- internals ---------------------------------------------------------------

  /** Issues (or replaces) the sign-in code and queues the email. Returns when the code expires. */
  private async sendLoginCode(tx: Tx, user: UserForSignIn): Promise<Date> {
    const otp = await this.challenges.issueOtp(tx, user.id, 'LOGIN_OTP');
    await this.mail.enqueue(tx, {
      to: user.email,
      subject: 'Your AutoHub sign-in code',
      text:
        `Your AutoHub sign-in code is ${otp.code}.\n` +
        'It expires in 5 minutes and can be used once.\n\n' +
        'If you did not just try to sign in, someone may know your password. ' +
        'Change it now and tell your AutoHub administrator.',
    });
    await this.audit.record(tx, {
      action: AuditAction.LoginCodeSent,
      outcome: 'SUCCESS',
      actor: this.actorOf(user),
    });
    return otp.expiresAt;
  }

  private async openSession(
    tx: Tx,
    user: UserForSignIn,
  ): Promise<AuthenticatedSession> {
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
      metadata: { mfaMethod: 'email-otp' },
    });
    return this.buildSession(tx, user, sessionId, refreshToken);
  }

  private async buildSession(
    tx: Tx,
    user: UserForSignIn,
    sessionId: string,
    refreshToken: IssuedRefreshToken,
  ): Promise<AuthenticatedSession> {
    const access = await this.accessTokens.issue({
      userId: user.id,
      sessionId,
    });
    const profile = await this.users.findById(tx, user.id);
    if (!profile) throw new UnauthorizedException(INVALID_SESSION);
    const dealer = await this.users.dealerPurchasingState(
      tx,
      profile.dealerId,
      profile.email,
    );
    return {
      accessToken: access.token,
      tokenType: 'Bearer',
      expiresIn: access.expiresIn,
      refreshToken,
      user: toCurrentUserResponse(profile, dealer),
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
    options: {
      countAttempt?: boolean;
      action?: typeof AuditAction.LoginFailed | typeof AuditAction.MfaFailed;
    } = {},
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
      await this.audit.record(tx, {
        action: AuditAction.SignInClientBlocked,
        outcome: 'SUCCESS',
        actor,
      });
    }
    const failures = await this.users.recordFailedSignIn(tx, user.id);
    if (failures >= MAX_FAILED_SIGN_INS) {
      const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
      await this.users.lockUntil(tx, user.id, lockedUntil);
      await this.challenges.invalidate(tx, user.id, [
        'MFA_VERIFY',
        'LOGIN_OTP',
      ]);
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
    if (!principal)
      throw new Error('AuthService requires an authenticated principal');
    return principal;
  }
}
