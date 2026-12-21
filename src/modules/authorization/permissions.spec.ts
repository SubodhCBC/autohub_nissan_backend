import { describe, expect, it } from 'vitest';
import { UserRole } from '../../generated/prisma/enums.js';
import { hasPermission, Permission, permissionsOf, ROLE_PERMISSIONS } from './permissions.js';

describe('permission matrix', () => {
  it('defines permissions for every role', () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(Object.values(UserRole).sort());
  });

  it('keeps the read-only auditor and Heiwa Auto read-only', () => {
    for (const role of ['READONLY_AUDITOR', 'HEIWA_AUTO'] as const) {
      const writes = permissionsOf(role).filter((p) => !/:(read|browse|view|export)/.test(p) && !p.endsWith(':read-all'));
      expect(writes).toEqual([]);
    }
    expect(hasPermission('HEIWA_AUTO', Permission.AuditRead)).toBe(false);
  });

  it('lets only Nissan staff manage dealerships; AutoHub administrators only read them', () => {
    const rolesWith = (permission: Permission) => Object.values(UserRole).filter((role) => hasPermission(role, permission)).sort();
    const nissan = ['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'];
    expect(rolesWith(Permission.DealerApplicationsReview)).toEqual(nissan);
    expect(rolesWith(Permission.DealersManage)).toEqual(nissan);
    expect(rolesWith(Permission.DealersRestrict)).toEqual(nissan);
    expect(rolesWith(Permission.DealersApproveNfs)).toEqual(['NISSAN_FINANCIAL_SERVICES']);
    expect(rolesWith(Permission.DealersApproveNnz)).toEqual(['NISSAN_NZ']);
    expect(hasPermission('AUTOHUB_ADMIN', Permission.DealersRead)).toBe(true);
  });

  it('keeps Nissan staff to dealer management and the approval trail', () => {
    const shared = [
      Permission.DealersRead,
      Permission.DealerApplicationsReview,
      Permission.DealersManage,
      Permission.DealersRestrict,
      Permission.AuditReadApprovals,
      Permission.ReportsExport,
      Permission.SettingsRead,
    ];
    expect(permissionsOf('NISSAN_FINANCIAL_SERVICES')).toEqual([...shared, Permission.DealersApproveNfs].sort());
    expect(permissionsOf('NISSAN_NZ')).toEqual([...shared, Permission.DealersApproveNnz].sort());
    expect(hasPermission('NISSAN_NZ', Permission.AuditRead)).toBe(false);
  });

  it('lets only AutoHub staff manage platform users and read the audit log', () => {
    const rolesWith = (permission: Permission) => Object.values(UserRole).filter((role) => hasPermission(role, permission)).sort();
    expect(rolesWith(Permission.UsersManage)).toEqual(['AUTOHUB_ADMIN']);
    expect(rolesWith(Permission.AuditRead)).toEqual(['AUTOHUB_ADMIN', 'READONLY_AUDITOR']);
  });

  it('never gives dealers cross-dealer or pricing-control powers', () => {
    expect(hasPermission('DEALER', Permission.OrdersReadAll)).toBe(false);
    expect(hasPermission('DEALER', Permission.SettingsManage)).toBe(false);
    expect(hasPermission('DEALER', Permission.AuditRead)).toBe(false);
    expect(hasPermission('DEALER', Permission.DealersRead)).toBe(false);
    expect(hasPermission('DEALER', Permission.DealersRestrict)).toBe(false);
    expect(hasPermission('DEALER', Permission.AuditReadApprovals)).toBe(false);
  });
});
