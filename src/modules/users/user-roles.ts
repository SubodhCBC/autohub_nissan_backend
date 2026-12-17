import { UserRole } from '../../generated/prisma/enums.js';

/**
 * Display names of the portal roles, in the order the admin Users page lists them. `satisfies
 * Record<UserRole, string>` makes `tsc` fail when a role is added to the enum without a label here.
 */
export const USER_ROLE_LABELS = {
  AUTOHUB_ADMIN: 'Autohub Administrator',
  READONLY_AUDITOR: 'Read-only Auditor',
  HEIWA_AUTO: 'Heiwa Auto',
  DEALER: 'Dealer',
  NISSAN_FINANCIAL_SERVICES: 'Nissan Financial Services',
  NISSAN_NZ: 'Nissan New Zealand',
} as const satisfies Record<UserRole, string>;

export const USER_ROLE_ORDER = Object.keys(USER_ROLE_LABELS) as UserRole[];
