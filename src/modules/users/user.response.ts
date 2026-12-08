import type { UserRole, UserStatus } from '../../generated/prisma/enums.js';
import { permissionsOf, type Permission } from '../authorization/permissions.js';
import type { UserRecord } from './users.repository.js';

/** The only user shape the API ever returns. */
export interface UserResponse {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  status: UserStatus;
  dealerId: string | null;
  mfaEnabled: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/** The signed-in user, plus their permissions so the UI can hide what they cannot do. */
export interface CurrentUserResponse extends UserResponse {
  permissions: Permission[];
}

export function toUserResponse(user: UserRecord): UserResponse {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    status: user.status,
    dealerId: user.dealerId,
    mfaEnabled: user.mfaEnabledAt !== null,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

export function toCurrentUserResponse(user: UserRecord): CurrentUserResponse {
  return { ...toUserResponse(user), permissions: permissionsOf(user.role) };
}
