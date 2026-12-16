import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService, type Tx } from '../../../database/database.service.js';
import { AuditAction } from '../../audit/audit-actions.js';
import { AuditService } from '../../audit/audit.service.js';
import { MailService } from '../../mail/mail.service.js';
import { SessionsService } from '../../sessions/sessions.service.js';
import { UsersRepository, type UserForSignIn } from '../../users/users.repository.js';
import { ChallengesService, type IssuedChallenge } from '../challenges/challenges.service.js';
import { PasswordHasher } from './password-hasher.service.js';
import { passwordPolicyViolations } from './password-policy.js';

/** One emailed code per minute per account (prevents mail bombing). */
const OTP_RESEND_COOLDOWN_MS = 60_000;
/**
 * Wrong codes allowed per account per rolling 24 hours, across ALL codes issued.
 * Each code already allows only 5 tries, but without this cap an attacker could
 * request a fresh code every minute and make ~7,200 guesses a day.
 * With the cap, the chance of guessing a 6-digit code is at most 10 in 1,000,000 per day.
 */
export const MAX_DAILY_OTP_FAILURES = 10;
const DAY_MS = 24 * 60 * 60_000;
const INVALID_CODE = 'Invalid or expired code';

/**
 * Password reset — also used to ACTIVATE invited accounts:
 *   1. request(email)          → emails a 6-digit code (always answers 202)
 *   2. verifyCode(email, code) → exchanges a correct code for a reset token
 *   3. reset(token, password)  → sets the password, signs out every session
 *
 * Responses never reveal whether an email is registered: the code is written
 * to the mail outbox inside the transaction, so known and unknown emails take
 * the same time (no inline network send).
 */
@Injectable()
export class PasswordResetService {
  constructor(
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
    private readonly challenges: ChallengesService,
    private readonly sessions: SessionsService,
    private readonly passwords: PasswordHasher,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  async request(email: string): Promise<void> {
    await this.db.asSystem(async (tx) => {
      const user = await this.users.findForSignInByEmail(tx, email);
      if (!user || user.status === 'SUSPENDED') return;
      if (await this.dailyCapReached(tx, user.id)) return;

      const lastIssuedAt = await this.challenges.lastOtpIssuedAt(tx, user.id, 'PASSWORD_RESET_OTP');
      if (lastIssuedAt && Date.now() - lastIssuedAt.getTime() < OTP_RESEND_COOLDOWN_MS) return;

      const otp = await this.challenges.issueOtp(tx, user.id, 'PASSWORD_RESET_OTP');
      await this.mail.enqueue(tx, {
        to: user.email,
        subject: 'Your AutoHub verification code',
        text:
          `Your AutoHub verification code is ${otp.code}.\n` +
          'It expires in 10 minutes and can be used once.\n\n' +
          'If you did not request this, you can ignore this email. Your password has not been changed.',
      });
      await this.audit.record(tx, {
        action: AuditAction.PasswordResetRequested,
        outcome: 'SUCCESS',
        actor: { userId: user.id, role: user.role },
      });
    });
  }

  async verifyCode(email: string, code: string): Promise<IssuedChallenge> {
    const result = await this.db.asSystem(async (tx) => {
      const user = await this.users.findForSignInByEmail(tx, email);
      if (!user) return null;
      // Serialise verifications for this account so parallel guesses cannot overrun the daily cap.
      await this.users.lockForSignIn(tx, user.id);
      const failures = await this.challenges.otpFailuresSince(tx, user.id, 'PASSWORD_RESET_OTP', new Date(Date.now() - DAY_MS));
      if (failures >= MAX_DAILY_OTP_FAILURES) return null;

      const challenge = await this.challenges.findActiveOtp(tx, user.id, 'PASSWORD_RESET_OTP');
      if (!challenge) return null;

      if (!this.challenges.otpMatches(challenge, code)) {
        await this.challenges.registerFailedAttempt(tx, challenge);
        if (failures + 1 >= MAX_DAILY_OTP_FAILURES) await this.lockReset(tx, user);
        return null;
      }
      if (!(await this.challenges.consume(tx, challenge.id))) return null;
      return this.challenges.issueToken(tx, user.id, 'PASSWORD_RESET');
    });

    if (!result) throw new BadRequestException(INVALID_CODE);
    return result;
  }

  async reset(resetToken: string, newPassword: string): Promise<void> {
    const target = await this.db.asSystem(async (tx) => {
      const challenge = await this.challenges.findActiveByToken(tx, 'PASSWORD_RESET', resetToken);
      const user = challenge && (await this.users.findForSignInById(tx, challenge.userId));
      return challenge && user ? { challenge, user } : null;
    });
    if (!target) throw new BadRequestException('Invalid or expired reset link');

    // Validate before consuming the token, so a rejected password can be retried.
    const problems = passwordPolicyViolations(newPassword, target.user);
    if (problems.length > 0) throw new BadRequestException(problems);
    const passwordHash = await this.passwords.hash(newPassword);

    const completed = await this.db.asSystem(async (tx) => {
      if (!(await this.challenges.consume(tx, target.challenge.id))) return false;
      await this.users.setPassword(tx, target.user.id, passwordHash);
      await this.sessions.revokeAllForUser(tx, target.user.id, 'password_reset');
      await this.challenges.invalidate(tx, target.user.id, ['PASSWORD_RESET_OTP', 'PASSWORD_RESET', 'MFA_VERIFY', 'LOGIN_OTP']);
      await this.audit.record(tx, {
        action: AuditAction.PasswordResetCompleted,
        outcome: 'SUCCESS',
        actor: { userId: target.user.id, role: target.user.role },
      });
      return true;
    });
    if (!completed) throw new BadRequestException('Invalid or expired reset link');
  }

  private async dailyCapReached(tx: Tx, userId: string): Promise<boolean> {
    const failures = await this.challenges.otpFailuresSince(tx, userId, 'PASSWORD_RESET_OTP', new Date(Date.now() - DAY_MS));
    return failures >= MAX_DAILY_OTP_FAILURES;
  }

  /** The daily budget is spent: burn outstanding codes, audit, and tell the account owner. */
  private async lockReset(tx: Tx, user: UserForSignIn): Promise<void> {
    await this.challenges.invalidate(tx, user.id, ['PASSWORD_RESET_OTP', 'PASSWORD_RESET']);
    await this.audit.record(tx, {
      action: AuditAction.PasswordResetLocked,
      outcome: 'DENIED',
      actor: { userId: user.id, role: user.role },
      metadata: { reason: 'daily_code_failure_cap', cap: MAX_DAILY_OTP_FAILURES },
    });
    await this.mail.enqueue(tx, {
      to: user.email,
      subject: 'Password reset blocked on your AutoHub account',
      text:
        'Someone entered too many wrong verification codes for your AutoHub account, so password reset ' +
        'is blocked for 24 hours. Your password has not been changed.\n\n' +
        'If this was not you, contact your AutoHub administrator.',
    });
  }
}
