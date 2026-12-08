import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { toCursorPage, type CursorPage } from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import {
  toCurrentUserResponse,
  toUserResponse,
  type CurrentUserResponse,
  type UserResponse,
} from './user.response.js';
import { UsersRepository, type UserRecord } from './users.repository.js';
import type { CreateUserInput, ListUsersQuery, UpdateUserStatusInput } from './users.schemas.js';

/**
 * User administration. Runs as the current user, so PostgreSQL RLS decides
 * which rows are visible: staff see everyone, a dealer admin sees only their
 * own dealership, everyone else sees only themselves.
 *
 * Every change to a platform administrator (created, suspended, reactivated,
 * MFA reset) also emails every OTHER active administrator, so one compromised
 * admin account cannot quietly create or disable admins.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  me(): Promise<CurrentUserResponse> {
    const principal = this.requirePrincipal();
    return this.db.asCurrentUser(async (tx) => {
      const user = await this.users.findById(tx, principal.userId);
      if (!user) throw new NotFoundException();
      return toCurrentUserResponse(user);
    });
  }

  list(query: ListUsersQuery): Promise<CursorPage<UserResponse>> {
    return this.db.asCurrentUser(async (tx) =>
      toCursorPage(await this.users.list(tx, query), query.limit, toUserResponse),
    );
  }

  /**
   * Creates an account in PENDING_ACTIVATION. There is no initial password:
   * the user sets one through the emailed one-time-code flow. The invitation
   * is queued in the same transaction, so a mail outage never fails the request.
   */
  async create(input: CreateUserInput): Promise<UserResponse> {
    const principal = this.requirePrincipal();
    const user = await this.db.asCurrentUser(async (tx) => {
      if (input.dealerId && !(await tx.dealer.findUnique({ where: { id: input.dealerId }, select: { id: true } }))) {
        throw new BadRequestException('Unknown dealer');
      }
      let created: UserRecord;
      try {
        created = await this.users.create(tx, input);
      } catch (error) {
        if (isUniqueViolation(error)) throw new ConflictException('A user with this email already exists');
        throw error;
      }
      await this.audit.record(tx, {
        action: AuditAction.UserCreated,
        outcome: 'SUCCESS',
        target: { type: 'user', id: created.id },
        metadata: { role: created.role, dealerId: created.dealerId },
      });
      await this.mail.enqueue(tx, {
        to: created.email,
        subject: 'Your AutoHub account',
        text:
          `Hello ${created.fullName},\n\nAn AutoHub account has been created for you.\n` +
          'To activate it, open the AutoHub portal, choose "Forgot password" and follow the steps to set your password.\n',
      });
      if (created.role === 'AUTOHUB_ADMIN') {
        await this.alertOtherAdmins(tx, [principal.userId, created.id], {
          subject: 'New AutoHub administrator created',
          text: `${principal.email} created a new AutoHub administrator account: ${created.email}.`,
        });
      }
      return created;
    });
    return toUserResponse(user);
  }

  async updateStatus(userId: string, { status }: UpdateUserStatusInput): Promise<UserResponse> {
    const principal = this.requirePrincipal();
    if (userId === principal.userId) {
      throw new BadRequestException('You cannot change the status of your own account');
    }

    const user = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.users.findById(tx, userId);
      if (!existing) throw new NotFoundException();
      const updated = await this.users.updateStatus(tx, userId, status);
      await this.audit.record(tx, {
        action: AuditAction.UserStatusChanged,
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
        metadata: { from: existing.status, to: status },
      });
      if (existing.role === 'AUTOHUB_ADMIN' && existing.status !== status) {
        await this.alertOtherAdmins(tx, [principal.userId, userId], {
          subject: 'AutoHub administrator status changed',
          text: `${principal.email} changed the status of administrator ${existing.email} from ${existing.status} to ${status}.`,
        });
      }
      return updated;
    });

    if (status === 'SUSPENDED') {
      // Access tokens are already rejected (the guard re-checks status per request);
      // revoking sessions also stops any further refresh.
      await this.db.asSystem((tx) => this.sessions.revokeAllForUser(tx, userId, 'user_suspended'));
    }
    return toUserResponse(user);
  }

  /**
   * Admin-assisted recovery for a user who lost their authenticator AND their
   * recovery codes. Removes the factor, signs the user out everywhere, and the
   * next sign-in requires a fresh enrolment. The user is told by email.
   */
  async resetMfa(userId: string): Promise<UserResponse> {
    const principal = this.requirePrincipal();
    if (userId === principal.userId) {
      throw new BadRequestException('You cannot reset MFA on your own account');
    }
    // Visibility (and therefore permission to act) is decided by RLS as the caller.
    const target = await this.db.asCurrentUser((tx) => this.users.findById(tx, userId));
    if (!target) throw new NotFoundException();

    const updated = await this.db.asSystem(async (tx) => {
      await this.users.resetMfa(tx, userId);
      await this.sessions.revokeAllForUser(tx, userId, 'mfa_reset');
      await tx.authChallenge.updateMany({
        where: { userId, purpose: { in: ['MFA_VERIFY', 'MFA_ENROLL'] }, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      await this.audit.record(tx, {
        action: AuditAction.UserMfaReset,
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
      });
      await this.mail.enqueue(tx, {
        to: target.email,
        subject: 'Two-step verification was reset on your AutoHub account',
        text:
          'An AutoHub administrator reset two-step verification on your account. ' +
          'You will be asked to set up your authenticator app the next time you sign in.\n\n' +
          'If you did not ask for this, contact your AutoHub administrator immediately.',
      });
      if (target.role === 'AUTOHUB_ADMIN') {
        await this.alertOtherAdmins(tx, [principal.userId, userId], {
          subject: 'AutoHub administrator MFA reset',
          text: `${principal.email} reset two-step verification for administrator ${target.email}.`,
        });
      }
      return this.users.findById(tx, userId);
    });
    if (!updated) throw new NotFoundException();
    return toUserResponse(updated);
  }

  private async alertOtherAdmins(
    tx: Tx,
    exceptUserIds: readonly string[],
    message: { readonly subject: string; readonly text: string },
  ): Promise<void> {
    for (const to of await this.users.activeAdminEmails(tx, exceptUserIds)) {
      await this.mail.enqueue(tx, {
        to,
        subject: message.subject,
        text: `${message.text}\n\nIf this was not expected, review the audit log and contact your security team.`,
      });
    }
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('UsersService requires an authenticated principal');
    return principal;
  }
}
