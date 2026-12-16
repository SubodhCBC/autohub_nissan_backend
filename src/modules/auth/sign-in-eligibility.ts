import type { DealerStatus, UserRole, UserStatus } from '../../generated/prisma/enums.js';

export type SignInBlock = 'account_not_active' | 'dealer_not_active';

interface EligibilityInput {
  readonly status: UserStatus;
  readonly role: UserRole;
  readonly dealer: { readonly status: DealerStatus } | null;
}

/**
 * Whether an account may hold a session. Checked at sign-in AND on every
 * authenticated request, so suspending a user or a dealership is immediate.
 *
 * A dealer signs in while its application is open, approved or rejected: what it
 * may do then follows the dealership's status (browse while pending, buy once
 * approved and not stopped). Only a suspended dealership is shut out.
 */
export function signInBlockReason(user: EligibilityInput): SignInBlock | null {
  if (user.status !== 'ACTIVE') return 'account_not_active';
  if (user.role === 'DEALER' && (!user.dealer || user.dealer.status === 'SUSPENDED')) return 'dealer_not_active';
  return null;
}
