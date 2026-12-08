import type { UserRole } from '../../generated/prisma/enums.js';

/**
 * The authenticated caller, resolved from the database on every request
 * (never trusted from token claims), so a role change or suspension applies at once.
 */
export interface Principal {
  readonly userId: string;
  readonly sessionId: string;
  readonly email: string;
  readonly role: UserRole;
  readonly dealerId: string | null;
}
