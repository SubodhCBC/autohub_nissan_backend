import type { UserRole } from '../../generated/prisma/enums.js';

/**
 * Fine-grained permissions. Routes ask for permissions, never for roles, so
 * changing who may do what is a one-line change in ROLE_PERMISSIONS below.
 */
export const Permission = {
  // Platform (Phase 1)
  UsersRead: 'users:read',
  UsersManage: 'users:manage',
  FilesUpload: 'files:upload',
  FilesRead: 'files:read',
  AuditRead: 'audit:read',

  // Programme domain — USER_ROLES.md §3 (endpoints arrive in Phase 2)
  DealerApplicationSubmit: 'dealer-application:submit',
  TermsAccept: 'terms:accept',
  StockBrowse: 'stock:browse',
  DealerPricingView: 'pricing:view-dealer',
  ReservationsCreate: 'reservations:create',
  OrdersReadOwn: 'orders:read-own',
  OrdersReadAll: 'orders:read-all',
  AdditionalCostsDecide: 'additional-costs:decide',
  AdditionalCostsPropose: 'additional-costs:propose',
  DealerUsersManage: 'dealer-users:manage',
  DealerApplicationsReview: 'dealer-applications:review',
  PricingZonesAssign: 'pricing-zones:assign',
  AllocationsManage: 'allocations:manage',
  MilestonesUpdate: 'milestones:update',
  MilestonesUpdateJapan: 'milestones:update-japan',
  VehiclesManage: 'vehicles:manage',
  VehiclesBatchImport: 'vehicles:batch-import',
  ReportsExport: 'reports:export',
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

const P = Permission;

const DEALER_USER_PERMISSIONS = [
  P.TermsAccept,
  P.StockBrowse,
  P.DealerPricingView,
  P.ReservationsCreate,
  P.OrdersReadOwn,
  P.AdditionalCostsDecide,
  P.FilesUpload,
  P.FilesRead,
] as const;

/** The permissions matrix from USER_ROLES.md §3 — least privilege per role. */
export const ROLE_PERMISSIONS: Readonly<Record<UserRole, ReadonlySet<Permission>>> = {
  DEALER_APPLICANT: new Set([P.DealerApplicationSubmit, P.TermsAccept]),
  DEALER_USER: new Set(DEALER_USER_PERMISSIONS),
  DEALER_ADMIN: new Set([...DEALER_USER_PERMISSIONS, P.DealerUsersManage, P.UsersRead]),
  AUTOHUB_ADMIN: new Set([
    P.StockBrowse,
    P.DealerPricingView,
    P.OrdersReadAll,
    P.AdditionalCostsPropose,
    P.DealerApplicationsReview,
    P.PricingZonesAssign,
    P.AllocationsManage,
    P.MilestonesUpdate,
    P.ReportsExport,
    P.AuditRead,
    P.UsersRead,
    P.UsersManage,
    P.FilesUpload,
    P.FilesRead,
  ]),
  NISSAN_JAPAN: new Set([
    P.StockBrowse,
    P.VehiclesManage,
    P.VehiclesBatchImport,
    P.MilestonesUpdateJapan,
    P.FilesUpload,
    P.FilesRead,
  ]),
  READONLY_AUDITOR: new Set([
    P.StockBrowse,
    P.DealerPricingView,
    P.OrdersReadAll,
    P.ReportsExport,
    P.AuditRead,
    P.UsersRead,
    P.FilesRead,
  ]),
};

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function permissionsOf(role: UserRole): Permission[] {
  return [...ROLE_PERMISSIONS[role]].sort();
}
