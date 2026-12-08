import { SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions.js';

export const PERMISSIONS_KEY = 'authz:permissions';
export const ANY_AUTHENTICATED_KEY = 'authz:any-authenticated';

/**
 * The caller needs ALL listed permissions. Checked by `PermissionsGuard`;
 * record-level access (which rows) is then enforced by PostgreSQL RLS.
 */
export const RequirePermissions = (...permissions: [Permission, ...Permission[]]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);

/**
 * Any signed-in user may call the route (e.g. `GET /users/me`). Must be stated
 * explicitly — a route that declares no access rule is denied.
 */
export const AnyAuthenticatedUser = () => SetMetadata(ANY_AUTHENTICATED_KEY, true);
