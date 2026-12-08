import type { DealerStatus, UserRole, UserStatus } from '../../generated/prisma/enums.js';

export type SignInBlock = 'account_not_active' | 'dealer_not_active';

interface EligibilityInput {
  readonly status: UserStatus;
  readonly role: UserRole;
  readonly dealer: { readonly status: DealerStatus } | null;
}

const APPROVED_DEALER_ROLES: ReadonlySet<UserRole> = new Set(['DEALER_USER', 'DEALER_ADMIN']);

/**
 * Whether an account may hold a session. Checked at sign-in AND on every
 * authenticated request, so suspending a user or a dealership is immediate.
 */
export function signInBlockReason(user: EligibilityInput): SignInBlock | null {
  if (user.status !== 'ACTIVE') return 'account_not_active';
  if (user.dealer?.status === 'SUSPENDED') return 'dealer_not_active';
  if (APPROVED_DEALER_ROLES.has(user.role) && user.dealer?.status !== 'APPROVED') return 'dealer_not_active';
  return null;
}
