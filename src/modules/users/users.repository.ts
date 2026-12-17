import { Injectable } from '@nestjs/common';
import { cursorPageArgs, offsetArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type {
  Prisma,
  UserRole,
  UserStatus,
} from '../../generated/prisma/client.js';
import type { DealerPurchasingState } from '../dealers/dealer.response.js';
import type { ListUsersQuery } from './users.schemas.js';

/** Columns safe to return from the API — the password hash is never selected here. */
const publicUserSelect = {
  id: true,
  email: true,
  fullName: true,
  role: true,
  status: true,
  dealerId: true,
  lastLoginAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type UserRecord = Prisma.UserGetPayload<{
  select: typeof publicUserSelect;
}>;

const userDetailSelect = {
  ...publicUserSelect,
  dealer: { select: { id: true, legalName: true } },
} satisfies Prisma.UserSelect;

export type UserDetailRecord = Prisma.UserGetPayload<{
  select: typeof userDetailSelect;
}>;

/** The GET /users filters, shared by the list and the role counts. */
export interface UserFilters {
  readonly role?: UserRole;
  readonly status?: UserStatus;
  readonly dealerId?: string;
  readonly search?: string;
}

function userFilterWhere({
  role,
  status,
  dealerId,
  search,
}: UserFilters): Prisma.UserWhereInput {
  return {
    role,
    status,
    dealerId,
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
}

/** Everything the sign-in flow needs to decide — including the password hash. */
const signInSelect = {
  ...publicUserSelect,
  passwordHash: true,
  failedLoginCount: true,
  lockedUntil: true,
  dealer: { select: { status: true } },
} satisfies Prisma.UserSelect;

export type UserForSignIn = Prisma.UserGetPayload<{
  select: typeof signInSelect;
}>;

export interface CreateUserData {
  readonly email: string;
  readonly fullName: string;
  readonly role: UserRole;
  readonly dealerId: string | null;
}

/**
 * Data access for users. Every method takes the caller's transaction, so the
 * service decides the RLS scope (`asCurrentUser` / `asSystem`) and the
 * transaction boundary.
 */
@Injectable()
export class UsersRepository {
  findById(tx: Tx, id: string): Promise<UserRecord | null> {
    return tx.user.findUnique({ where: { id }, select: publicUserSelect });
  }

  /** One user with their dealership's id and name (null for platform roles). */
  findDetailById(tx: Tx, id: string): Promise<UserDetailRecord | null> {
    return tx.user.findUnique({ where: { id }, select: userDetailSelect });
  }

  async list(
    tx: Tx,
    query: ListUsersQuery,
  ): Promise<{ rows: UserRecord[]; total?: number }> {
    const { page, cursor, limit } = query;
    const where = userFilterWhere(query);
    if (page !== undefined) {
      const rows = await tx.user.findMany({
        ...offsetArgs({ page, limit }),
        orderBy: { id: 'desc' },
        where,
        select: publicUserSelect,
      });
      return { rows, total: await tx.user.count({ where }) };
    }
    return {
      rows: await tx.user.findMany({
        ...cursorPageArgs({ cursor, limit }),
        where,
        select: publicUserSelect,
      }),
    };
  }

  /** Users per role for the GET /users filters (role excluded). Roles with no users are absent. */
  async countByRole(
    tx: Tx,
    filters: UserFilters,
  ): Promise<Map<UserRole, number>> {
    const groups = await tx.user.groupBy({
      by: ['role'],
      where: userFilterWhere(filters),
      _count: { _all: true },
    });
    return new Map(groups.map((group) => [group.role, group._count._all]));
  }

  /** Active platform administrators, for security notifications. */
  async activeAdminEmails(
    tx: Tx,
    exceptUserIds: readonly string[],
  ): Promise<string[]> {
    const admins = await tx.user.findMany({
      where: {
        role: 'AUTOHUB_ADMIN',
        status: 'ACTIVE',
        id: { notIn: [...exceptUserIds] },
      },
      select: { email: true },
    });
    return admins.map((admin) => admin.email);
  }

  create(tx: Tx, data: CreateUserData): Promise<UserRecord> {
    return tx.user.create({
      data: { ...data, status: 'PENDING_ACTIVATION' },
      select: publicUserSelect,
    });
  }

  update(
    tx: Tx,
    id: string,
    data: {
      readonly fullName?: string;
      readonly role?: UserRole;
      readonly dealerId?: string | null;
    },
  ): Promise<UserRecord> {
    return tx.user.update({ where: { id }, data, select: publicUserSelect });
  }

  /** Records that keep a user's history and block deleting the account (ON DELETE RESTRICT). */
  async historyCounts(
    tx: Tx,
    id: string,
  ): Promise<{
    purchases: number;
    files: number;
    photoQueueEntries: number;
    photoUploadLogs: number;
  }> {
    const purchases = await tx.purchase.count({
      where: { purchasedByUserId: id },
    });
    const files = await tx.storedFile.count({ where: { ownerUserId: id } });
    const photoQueueEntries = await tx.vehiclePhotoQueueEntry.count({
      where: { savedByUserId: id },
    });
    const photoUploadLogs = await tx.vehiclePhotoUploadLog.count({
      where: { uploadedByUserId: id },
    });
    return { purchases, files, photoQueueEntries, photoUploadLogs };
  }

  /** Deletes the account (RLS: administrators, never themselves). Returns how many rows went. */
  async delete(tx: Tx, id: string): Promise<number> {
    const { count } = await tx.user.deleteMany({ where: { id } });
    return count;
  }

  updateStatus(tx: Tx, id: string, status: UserStatus): Promise<UserRecord> {
    return tx.user.update({
      where: { id },
      data: { status },
      select: publicUserSelect,
    });
  }

  /** The dealership's Buy Now state and whether Nissan has restricted this user (by email). */
  async dealerPurchasingState(
    tx: Tx,
    dealerId: string | null,
    email: string,
  ): Promise<{
    readonly dealer: DealerPurchasingState;
    readonly userRestricted: boolean;
  } | null> {
    if (!dealerId) return null;
    const dealer = await tx.dealer.findUnique({
      where: { id: dealerId },
      select: {
        status: true,
        purchasingStoppedAt: true,
        complianceCentreId: true,
      },
    });
    if (!dealer) return null;
    const restriction = await tx.dealerUserRestriction.findUnique({
      where: { dealerId_email: { dealerId, email } },
      select: { id: true },
    });
    return { dealer, userRestricted: restriction !== null };
  }

  async deletePendingUser(tx: Tx, id: string): Promise<number> {
    const { count } = await tx.user.deleteMany({
      where: { id, status: 'PENDING_ACTIVATION' },
    });
    return count;
  }

  async userIdsForDealer(tx: Tx, dealerId: string): Promise<string[]> {
    const rows = await tx.user.findMany({
      where: { dealerId },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  // --- Authentication (called with the SYSTEM scope) --------------------------

  findForSignInByEmail(tx: Tx, email: string): Promise<UserForSignIn | null> {
    return tx.user.findUnique({ where: { email }, select: signInSelect });
  }

  findForSignInById(tx: Tx, id: string): Promise<UserForSignIn | null> {
    return tx.user.findUnique({ where: { id }, select: signInSelect });
  }

  /**
   * Locks the user row for the rest of the transaction and returns the current
   * lockout state. Concurrent sign-in attempts on one account queue here, so
   * each decides on the state the previous one committed.
   */
  async lockForSignIn(
    tx: Tx,
    id: string,
  ): Promise<{ lockedUntil: Date | null } | null> {
    const [row] = await tx.$queryRaw<{ locked_until: Date | null }[]>`
      SELECT "locked_until" FROM "users" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return row ? { lockedUntil: row.locked_until } : null;
  }

  /** Increments the failure counter atomically and returns the new value. */
  async recordFailedSignIn(tx: Tx, id: string): Promise<number> {
    const { failedLoginCount } = await tx.user.update({
      where: { id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    return failedLoginCount;
  }

  async lockUntil(tx: Tx, id: string, until: Date): Promise<void> {
    await tx.user.update({
      where: { id },
      data: { lockedUntil: until, failedLoginCount: 0 },
    });
  }

  async recordSuccessfulSignIn(tx: Tx, id: string): Promise<void> {
    await tx.user.update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
  }

  /** Sets a new password; activates an invited account; clears any lockout. */
  async setPassword(tx: Tx, id: string, passwordHash: string): Promise<void> {
    const user = await tx.user.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    });
    await tx.user.update({
      where: { id },
      data: {
        passwordHash,
        passwordChangedAt: new Date(),
        failedLoginCount: 0,
        lockedUntil: null,
        ...(user.status === 'PENDING_ACTIVATION'
          ? { status: 'ACTIVE' as const }
          : {}),
      },
    });
  }

  /** Upgrades a hash produced with older argon2 parameters. */
  async rehashPassword(
    tx: Tx,
    id: string,
    passwordHash: string,
  ): Promise<void> {
    await tx.user.update({ where: { id }, data: { passwordHash } });
  }
}
