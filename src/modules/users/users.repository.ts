import { Injectable } from '@nestjs/common';
import { cursorPageArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma, UserRole, UserStatus } from '../../generated/prisma/client.js';
import type { ListUsersQuery } from './users.schemas.js';

/** Columns safe to return from the API — the password hash is never selected here. */
const publicUserSelect = {
  id: true,
  email: true,
  fullName: true,
  role: true,
  status: true,
  dealerId: true,
  mfaEnabledAt: true,
  lastLoginAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type UserRecord = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

/** Everything the sign-in flow needs to decide — including the password hash. */
const signInSelect = {
  ...publicUserSelect,
  passwordHash: true,
  failedLoginCount: true,
  lockedUntil: true,
  dealer: { select: { status: true } },
} satisfies Prisma.UserSelect;

export type UserForSignIn = Prisma.UserGetPayload<{ select: typeof signInSelect }>;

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

  list(tx: Tx, { role, status, dealerId, ...page }: ListUsersQuery): Promise<UserRecord[]> {
    return tx.user.findMany({
      ...cursorPageArgs(page),
      where: { role, status, dealerId },
      select: publicUserSelect,
    });
  }

  /** Active platform administrators, for security notifications. */
  async activeAdminEmails(tx: Tx, exceptUserIds: readonly string[]): Promise<string[]> {
    const admins = await tx.user.findMany({
      where: { role: 'AUTOHUB_ADMIN', status: 'ACTIVE', id: { notIn: [...exceptUserIds] } },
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

  updateStatus(tx: Tx, id: string, status: UserStatus): Promise<UserRecord> {
    return tx.user.update({ where: { id }, data: { status }, select: publicUserSelect });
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
  async lockForSignIn(tx: Tx, id: string): Promise<{ lockedUntil: Date | null } | null> {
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
    await tx.user.update({ where: { id }, data: { lockedUntil: until, failedLoginCount: 0 } });
  }

  async recordSuccessfulSignIn(tx: Tx, id: string): Promise<void> {
    await tx.user.update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
  }

  /** Sets a new password; activates an invited account; clears any lockout. */
  async setPassword(tx: Tx, id: string, passwordHash: string): Promise<void> {
    const user = await tx.user.findUniqueOrThrow({ where: { id }, select: { status: true } });
    await tx.user.update({
      where: { id },
      data: {
        passwordHash,
        passwordChangedAt: new Date(),
        failedLoginCount: 0,
        lockedUntil: null,
        ...(user.status === 'PENDING_ACTIVATION' ? { status: 'ACTIVE' as const } : {}),
      },
    });
  }

  /**
   * Removes the TOTP factor and every recovery code, so the next sign-in
   * requires a fresh enrolment. SYSTEM scope only (credential tables).
   */
  async resetMfa(tx: Tx, id: string): Promise<void> {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId: id } });
    await tx.mfaFactor.deleteMany({ where: { userId: id } });
    await tx.user.update({ where: { id }, data: { mfaEnabledAt: null }, select: { id: true } });
  }

  /** Upgrades a hash produced with older argon2 parameters. */
  async rehashPassword(tx: Tx, id: string, passwordHash: string): Promise<void> {
    await tx.user.update({ where: { id }, data: { passwordHash } });
  }
}
