import type {
  DealerStatus,
  UserRole,
  UserStatus,
} from '../../generated/prisma/enums.js';

export type SignInBlock = 'account_not_active' | 'dealer_not_active';

/** Shown at sign-in, only after the password was correct, so it reveals nothing to a guesser. */
export const ACCOUNT_SUSPENDED_MESSAGE =
  'Your account has been suspended. Please contact your administrator.';
export const DEALERSHIP_SUSPENDED_MESSAGE =
  'Your dealership has been suspended. Please contact Nissan or AutoHub to have it reinstated.';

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
  if (
    user.role === 'DEALER' &&
    (!user.dealer || user.dealer.status === 'SUSPENDED')
  )
    return 'dealer_not_active';
  return null;
}

/**
 * The message for a blocked sign-in whose password was correct: suspended accounts and dealerships
 * are told so. Anything else (an account not yet activated) keeps the generic sign-in error.
 */
export function suspendedSignInMessage(user: EligibilityInput): string | null {
  if (user.status === 'SUSPENDED') return ACCOUNT_SUSPENDED_MESSAGE;
  if (
    user.status === 'ACTIVE' &&
    user.role === 'DEALER' &&
    user.dealer?.status === 'SUSPENDED'
  ) {
    return DEALERSHIP_SUSPENDED_MESSAGE;
  }
  return null;
}
