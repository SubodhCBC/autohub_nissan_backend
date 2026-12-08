import { Injectable } from '@nestjs/common';
import { generateOpaqueToken } from '../../common/crypto/random.js';
import { TokenHasher } from '../../common/crypto/token-hasher.service.js';
import { AppConfig } from '../../config/app-config.js';
import type { NonTenantClient, Tx } from '../../database/database.service.js';
import type { DealerStatus, Prisma, Session, UserRole, UserStatus } from '../../generated/prisma/client.js';

export interface SessionMetadata {
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface IssuedRefreshToken {
  /** The raw token — returned to the client once, stored only as an HMAC. */
  readonly value: string;
  readonly expiresAt: Date;
}

export type RevocationReason =
  | 'logout'
  | 'logout_all'
  | 'password_changed'
  | 'password_reset'
  | 'refresh_token_reuse'
  | 'user_suspended'
  | 'mfa_reset';

export type RotationResult =
  | { readonly kind: 'rotated'; readonly sessionId: string; readonly userId: string; readonly refreshToken: IssuedRefreshToken }
  | { readonly kind: 'reused'; readonly sessionId: string; readonly userId: string }
  | { readonly kind: 'invalid' };

const sessionUserSelect = {
  id: true,
  email: true,
  role: true,
  status: true,
  dealerId: true,
  dealer: { select: { status: true } },
} satisfies Prisma.UserSelect;

export type SessionUser = Prisma.UserGetPayload<{ select: typeof sessionUserSelect }>;

interface SessionPrincipalRow {
  user_id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  dealer_id: string | null;
  dealer_status: DealerStatus | null;
}

/**
 * Server-side sessions with rotating refresh tokens.
 *
 * - Each refresh consumes the presented token and issues a new one.
 * - Presenting an already-consumed token means it was copied: the whole
 *   session is revoked, so both the thief and the victim must sign in again.
 * - Sessions expire after an idle period and at an absolute maximum age.
 *
 * All methods run inside the caller's transaction (SYSTEM scope).
 */
@Injectable()
export class SessionsService {
  constructor(
    private readonly config: AppConfig,
    private readonly hasher: TokenHasher,
  ) {}

  async start(tx: Tx, userId: string, metadata: SessionMetadata) {
    const now = new Date();
    const session = await tx.session.create({
      data: {
        userId,
        expiresAt: new Date(now.getTime() + this.config.auth.sessionAbsoluteTimeoutMs),
        ipAddress: metadata.ipAddress,
        userAgent: metadata.userAgent?.slice(0, 256) ?? null,
      },
    });
    const refreshToken = await this.issueRefreshToken(tx, session, now);
    return { sessionId: session.id, refreshToken };
  }

  async rotate(tx: Tx, presentedToken: string): Promise<RotationResult> {
    const now = new Date();
    const token = await tx.refreshToken.findUnique({
      where: { tokenHash: this.hasher.hash('refresh-token', presentedToken) },
      include: { session: true },
    });
    if (!token) return { kind: 'invalid' };

    const { session } = token;
    const reused = (): RotationResult => ({ kind: 'reused', sessionId: session.id, userId: session.userId });

    if (token.consumedAt) {
      await this.revoke(tx, session.id, 'refresh_token_reuse');
      return reused();
    }
    if (token.expiresAt <= now || !this.isActive(session, now)) return { kind: 'invalid' };

    // Conditional update: of two concurrent requests with the same token, only one wins.
    const { count } = await tx.refreshToken.updateMany({
      where: { id: token.id, consumedAt: null },
      data: { consumedAt: now },
    });
    if (count !== 1) {
      await this.revoke(tx, session.id, 'refresh_token_reuse');
      return reused();
    }

    await tx.session.update({ where: { id: session.id }, data: { lastActiveAt: now } });
    const refreshToken = await this.issueRefreshToken(tx, session, now);
    return { kind: 'rotated', sessionId: session.id, userId: session.userId, refreshToken };
  }

  /**
   * The session behind an access token, with its user — or null when it is
   * revoked, expired (idle or absolute) or belongs to someone else.
   *
   * One statement, no transaction: `app.session_principal` sets the SYSTEM
   * scope for its own duration and only works for the `autohub_auth` role.
   */
  async findActiveWithUser(db: NonTenantClient, sessionId: string, userId: string): Promise<SessionUser | null> {
    const [row] = await db.$queryRaw<SessionPrincipalRow[]>`
      SELECT * FROM app.session_principal(
        ${sessionId}::uuid, ${userId}::uuid, ${this.config.auth.sessionIdleTimeoutMs}::bigint)`;
    if (!row) return null;
    return {
      id: row.user_id,
      email: row.email,
      role: row.role,
      status: row.status,
      dealerId: row.dealer_id,
      dealer: row.dealer_status ? { status: row.dealer_status } : null,
    };
  }

  async revoke(tx: Tx, sessionId: string, reason: RevocationReason): Promise<void> {
    await tx.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  async revokeAllForUser(
    tx: Tx,
    userId: string,
    reason: RevocationReason,
    options: { exceptSessionId?: string } = {},
  ): Promise<number> {
    const { count } = await tx.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(options.exceptSessionId ? { id: { not: options.exceptSessionId } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return count;
  }

  /** Revokes the session a refresh token belongs to (logout without an access token). */
  async revokeByRefreshToken(tx: Tx, presentedToken: string, reason: RevocationReason): Promise<Session | null> {
    const token = await tx.refreshToken.findUnique({
      where: { tokenHash: this.hasher.hash('refresh-token', presentedToken) },
      include: { session: true },
    });
    if (!token) return null;
    await this.revoke(tx, token.sessionId, reason);
    return token.session;
  }

  private isActive(session: Session, now: Date): boolean {
    const idleDeadline = session.lastActiveAt.getTime() + this.config.auth.sessionIdleTimeoutMs;
    return !session.revokedAt && session.expiresAt > now && idleDeadline > now.getTime();
  }

  private async issueRefreshToken(tx: Tx, session: Session, now: Date): Promise<IssuedRefreshToken> {
    const value = generateOpaqueToken();
    const idleExpiry = now.getTime() + this.config.auth.sessionIdleTimeoutMs;
    const expiresAt = new Date(Math.min(idleExpiry, session.expiresAt.getTime()));
    await tx.refreshToken.create({
      data: { sessionId: session.id, tokenHash: this.hasher.hash('refresh-token', value), expiresAt },
    });
    return { value, expiresAt };
  }
}
