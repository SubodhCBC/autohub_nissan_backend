import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import {
  toCursorPage,
  toNumberedPage,
  type Page,
} from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from '../../database/prisma-errors.js';
import { AuditAction } from '../audit/audit-actions.js';
import { changesMetadata, fieldChanges } from '../audit/audit-changes.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import {
  toCurrentUserResponse,
  toUserDetailResponse,
  toUserResponse,
  toUserRoleCountsResponse,
  type CurrentUserResponse,
  type UserDetailResponse,
  type UserResponse,
  type UserRoleCountsResponse,
} from './user.response.js';
import { UsersRepository, type UserRecord } from './users.repository.js';
import {
  isDealerRole,
  type CreateUserInput,
  type ListUsersQuery,
  type UpdateUserInput,
  type UpdateUserStatusInput,
  type UserRoleCountsQuery,
} from './users.schemas.js';

/**
 * User administration. Runs as the current user, so PostgreSQL RLS decides
 * which rows are visible: staff see everyone, a dealer admin sees only their
 * own dealership, everyone else sees only themselves.
 *
 * Every change to a platform administrator (created, suspended, reactivated)
 * also emails every OTHER active administrator, so one compromised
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
      return toCurrentUserResponse(
        user,
        await this.users.dealerPurchasingState(tx, user.dealerId, user.email),
      );
    });
  }

  list(query: ListUsersQuery): Promise<Page<UserResponse>> {
    return this.db.asCurrentUser(async (tx) => {
      const { rows, total } = await this.users.list(tx, query);
      return total !== undefined
        ? toNumberedPage(rows.map(toUserResponse), total, query.page!)
        : toCursorPage(rows, query.limit, toUserResponse);
    });
  }

  /** One user. 404 when the id does not exist or RLS hides it, so the two cannot be told apart. */
  findOne(userId: string): Promise<UserDetailResponse> {
    return this.db.asCurrentUser(async (tx) => {
      const user = await this.users.findDetailById(tx, userId);
      if (!user) throw new NotFoundException('User not found');
      return toUserDetailResponse(user);
    });
  }

  /** Users per role for the role filter, narrowed by the other GET /users filters. */
  roleCounts(query: UserRoleCountsQuery): Promise<UserRoleCountsResponse> {
    return this.db.asCurrentUser(async (tx) =>
      toUserRoleCountsResponse(await this.users.countByRole(tx, query)),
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
      if (
        input.dealerId &&
        !(await tx.dealer.findUnique({
          where: { id: input.dealerId },
          select: { id: true },
        }))
      ) {
        throw new BadRequestException('Unknown dealer');
      }
      let created: UserRecord;
      try {
        created = await this.users.create(tx, input);
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ConflictException('A user with this email already exists');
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

  /**
   * Edits name, role and dealership. A dealer role needs a dealership and a platform role must not
   * have one, judged on the account as it will be after the change. An administrator cannot change
   * their own role (no self-demotion that locks the platform out). Tokens carry no role, so a new
   * role applies on the user's next request.
   */
  async update(userId: string, input: UpdateUserInput): Promise<UserResponse> {
    const principal = this.requirePrincipal();
    if (
      userId === principal.userId &&
      (input.role !== undefined || input.dealerId !== undefined)
    ) {
      throw new BadRequestException(
        'You cannot change the role or dealership of your own account',
      );
    }

    const user = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.users.findById(tx, userId);
      if (!existing) throw new NotFoundException();

      const role = input.role ?? existing.role;
      const dealerId =
        input.dealerId !== undefined ? input.dealerId : existing.dealerId;
      if (isDealerRole(role) !== (dealerId !== null)) {
        throw new BadRequestException(
          'The DEALER role requires a dealerId; other roles must not have one',
        );
      }
      if (
        input.dealerId &&
        !(await tx.dealer.findUnique({
          where: { id: input.dealerId },
          select: { id: true },
        }))
      ) {
        throw new BadRequestException('Unknown dealer');
      }

      const changes = {
        ...(input.fullName !== undefined && input.fullName !== existing.fullName
          ? { fullName: input.fullName }
          : {}),
        ...(role !== existing.role ? { role } : {}),
        ...(dealerId !== existing.dealerId ? { dealerId } : {}),
      };
      if (Object.keys(changes).length === 0) return existing;

      const updated = await this.users.update(tx, userId, changes);
      await this.audit.record(tx, {
        action: AuditAction.UserUpdated,
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
        metadata: {
          updatedFields: Object.keys(changes),
          ...(changes.role
            ? { roleFrom: existing.role, roleTo: changes.role }
            : {}),
          ...('dealerId' in changes
            ? { dealerFrom: existing.dealerId, dealerTo: dealerId }
            : {}),
          ...changesMetadata(fieldChanges(existing, updated, Object.keys(changes))),
        },
      });
      if (
        changes.role &&
        (existing.role === 'AUTOHUB_ADMIN' || changes.role === 'AUTOHUB_ADMIN')
      ) {
        await this.alertOtherAdmins(tx, [principal.userId, userId], {
          subject: 'AutoHub administrator role changed',
          text: `${principal.email} changed the role of ${existing.email} from ${existing.role} to ${changes.role}.`,
        });
      }
      return updated;
    });
    return toUserResponse(user);
  }

  /**
   * Deletes an account that has no business history. A user who bought a vehicle, uploaded a file
   * or saved queued photos keeps their account so those records stay attributable: 409, suspend
   * instead. Sessions and MFA material go with the account (FK cascade).
   */
  async remove(userId: string): Promise<void> {
    const principal = this.requirePrincipal();
    if (userId === principal.userId) {
      throw new BadRequestException('You cannot delete your own account');
    }

    const inUse = new ConflictException(
      'This user has purchases, uploaded files or saved photos and cannot be deleted. Suspend the account instead.',
    );
    await this.db.asCurrentUser(async (tx) => {
      const existing = await this.users.findById(tx, userId);
      if (!existing) throw new NotFoundException();

      const history = await this.users.historyCounts(tx, userId);
      if (Object.values(history).some((count) => count > 0)) throw inUse;
      let deleted: number;
      try {
        deleted = await this.users.delete(tx, userId);
      } catch (error) {
        // A reference the counts above could not see (another table, or rows hidden by RLS).
        if (isForeignKeyViolation(error)) throw inUse;
        throw error;
      }
      if (deleted !== 1) throw new NotFoundException();

      await this.audit.record(tx, {
        action: AuditAction.UserDeleted,
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
        metadata: {
          role: existing.role,
          status: existing.status,
          dealerId: existing.dealerId,
        },
      });
      if (existing.role === 'AUTOHUB_ADMIN') {
        await this.alertOtherAdmins(tx, [principal.userId], {
          subject: 'AutoHub administrator deleted',
          text: `${principal.email} deleted the administrator account ${existing.email}.`,
        });
      }
    });
  }

  async updateStatus(
    userId: string,
    { status }: UpdateUserStatusInput,
  ): Promise<UserResponse> {
    const principal = this.requirePrincipal();
    if (userId === principal.userId) {
      throw new BadRequestException(
        'You cannot change the status of your own account',
      );
    }

    const user = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.users.findById(tx, userId);
      if (!existing) throw new NotFoundException();
      const updated = await this.users.updateStatus(tx, userId, status);
      await this.audit.record(tx, {
        action: AuditAction.UserStatusChanged,
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
        metadata: {
          from: existing.status,
          to: status,
          ...changesMetadata(fieldChanges(existing, updated, ['status'])),
        },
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
      await this.db.asSystem((tx) =>
        this.sessions.revokeAllForUser(tx, userId, 'user_suspended'),
      );
    }
    return toUserResponse(user);
  }

  private async alertOtherAdmins(
    tx: Tx,
    exceptUserIds: readonly string[],
    message: { readonly subject: string; readonly text: string },
  ): Promise<void> {
    const recipients = await this.users.activeAdminEmails(tx, exceptUserIds);
    await this.mail.enqueueMany(
      tx,
      recipients.map((to) => ({
        to,
        subject: message.subject,
        text: `${message.text}\n\nIf this was not expected, review the audit log and contact your security team.`,
      })),
    );
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal)
      throw new Error('UsersService requires an authenticated principal');
    return principal;
  }
}
