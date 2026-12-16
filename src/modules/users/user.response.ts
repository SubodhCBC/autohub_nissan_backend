import type { UserRole, UserStatus } from '../../generated/prisma/enums.js';
import { toPurchasingResponse, type DealerPurchasingState, type PurchasingResponse } from '../dealers/dealer.response.js';
import type { UserRecord } from './users.repository.js';

/** The only user shape the API ever returns. */
export interface UserResponse {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  status: UserStatus;
  dealerId: string | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/**
 * The signed-in user (GET /users/me and the session body). No permissions and no dealerId: access is
 * decided by the backend on every request, and dealer routes use `/me` paths, so the client needs neither.
 */
export interface CurrentUserResponse extends Omit<UserResponse, 'dealerId'> {
  /**
   * The dealership's Buy Now state (as in GET /dealers/me), so the portal can show the pending or
   * stopped message on every page; null for every role but DEALER. A snapshot: Buy Now checks again,
   * and refuses with a message if it has changed since.
   */
  purchasing: PurchasingResponse | null;
}

export function toUserResponse(user: UserRecord): UserResponse {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    status: user.status,
    dealerId: user.dealerId,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

export function toCurrentUserResponse(
  user: UserRecord,
  dealer: { readonly dealer: DealerPurchasingState; readonly userRestricted: boolean } | null,
): CurrentUserResponse {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    status: user.status,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    purchasing: user.role === 'DEALER' && dealer ? toPurchasingResponse(dealer.dealer, dealer.userRestricted) : null,
  };
}
