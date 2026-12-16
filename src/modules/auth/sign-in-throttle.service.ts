import { Injectable } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import type { Tx } from '../../database/database.service.js';

/** Wrong passwords / sign-in codes one client may send for one account before it is blocked. */
export const MAX_FAILURES_PER_CLIENT = 5;
const WINDOW_MS = 15 * 60_000;
const BLOCK_MS = 15 * 60_000;

/**
 * Per (account, client IP) failure budget, kept in the shared rate-limit table.
 *
 * A hard account lock after a few failures lets anyone who knows an email lock
 * its owner out indefinitely. Blocking the *client* for that account instead
 * stops guessing without denying the real user, who signs in from another IP.
 * A much higher account-wide limit (AuthService.MAX_FAILED_SIGN_INS) still
 * catches distributed guessing.
 *
 * Methods take the caller's transaction so checks and updates commit (and are
 * serialised by the user-row lock) together with the sign-in decision.
 */
@Injectable()
export class SignInThrottle {
  async isBlocked(tx: Tx, userId: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
      SELECT coalesce("blocked_until" > clock_timestamp(), false) AS blocked
        FROM "rate_limit_buckets" WHERE "key" = ${this.key(userId)}`;
    return row?.blocked ?? false;
  }

  /** Counts one failure. Returns true when this failure exhausted the client's budget. */
  async registerFailure(tx: Tx, userId: string): Promise<boolean> {
    // rate_limit_hit blocks once hits EXCEED the limit, so the 5th failure blocks.
    const [row] = await tx.$queryRaw<{ is_blocked: boolean }[]>`
      SELECT is_blocked FROM app.rate_limit_hit(
        ${this.key(userId)}, ${WINDOW_MS}::int, ${MAX_FAILURES_PER_CLIENT - 1}::int, ${BLOCK_MS}::int)`;
    return row?.is_blocked ?? false;
  }

  private key(userId: string): string {
    return `signin-failures:${userId}:${RequestContext.current()?.clientIp ?? 'unknown'}`;
  }
}
