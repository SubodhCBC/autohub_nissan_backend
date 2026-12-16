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

  // Programme domain (Phase 2 — aligned with frontend portal & brief v1.1)
  DealerApplicationSubmit: 'dealer-application:submit',
  TermsAccept: 'terms:accept',
  DealersRead: 'dealers:read',
  DealerApplicationsReview: 'dealer-applications:review',
  DealersManage: 'dealers:manage',
  /** A dealer edits its own primary contact details. */
  DealerContactUpdate: 'dealer-contact:update',
  /** Nissan staff stop an approved dealership from buying, or let it buy again. */
  DealerPurchasingControl: 'dealers:purchasing-control',
  SettingsRead: 'settings:read',
  SettingsManage: 'settings:manage',
  StockBrowse: 'stock:browse',
  DealerPricingView: 'pricing:view-dealer',
  VehiclesManage: 'vehicles:manage',
  VehiclesBatchImport: 'vehicles:batch-import',
  OrdersBuyNow: 'orders:buy-now',
  OrdersRead: 'orders:read',
  OrdersReadOwn: 'orders:read-own',
  OrdersReadAll: 'orders:read-all',
  OrdersUpdate: 'orders:update',
  ReportsExport: 'reports:export',
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

const P = Permission;

/**
 * A dealership's login. It may browse while its application is open, but Buy Now
 * also needs the dealership to be approved by both Nissan organisations and not
 * stopped; PurchasesService checks that in the purchase transaction.
 */
const DEALER_PERMISSIONS = [
  P.DealerApplicationSubmit,
  P.DealerContactUpdate,
  P.TermsAccept,
  P.SettingsRead,
  P.StockBrowse,
  P.DealerPricingView,
  P.OrdersBuyNow,
  P.OrdersRead,
  P.OrdersReadOwn,
  P.FilesUpload,
  P.FilesRead,
] as const;

/** Nissan Financial Services and Nissan New Zealand: dealer approval and the purchase stop, nothing else. */
const NISSAN_STAFF_PERMISSIONS = [
  P.DealersRead,
  P.DealerApplicationsReview,
  P.DealerPurchasingControl,
  P.SettingsRead,
] as const;

/** Least-privilege role -> permission matrix. */
export const ROLE_PERMISSIONS: Readonly<Record<UserRole, ReadonlySet<Permission>>> = {
  DEALER: new Set(DEALER_PERMISSIONS),
  NISSAN_FINANCIAL_SERVICES: new Set(NISSAN_STAFF_PERMISSIONS),
  NISSAN_NZ: new Set(NISSAN_STAFF_PERMISSIONS),
  AUTOHUB_ADMIN: new Set([
    P.StockBrowse,
    P.DealerPricingView,
    P.OrdersRead,
    P.OrdersReadAll,
    P.OrdersUpdate,
    P.DealersRead,
    P.DealersManage,
    P.SettingsRead,
    P.SettingsManage,
    P.VehiclesManage,
    P.VehiclesBatchImport,
    P.ReportsExport,
    P.AuditRead,
    P.UsersRead,
    P.UsersManage,
    P.FilesUpload,
    P.FilesRead,
  ]),
  HEIWA_AUTO: new Set([P.StockBrowse, P.OrdersRead, P.OrdersReadAll, P.FilesRead, P.SettingsRead]),
  READONLY_AUDITOR: new Set([
    P.StockBrowse,
    P.DealerPricingView,
    P.OrdersRead,
    P.OrdersReadAll,
    P.DealersRead,
    P.SettingsRead,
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
