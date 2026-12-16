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

  it('lets only Nissan staff review dealer applications and stop or resume purchases', () => {
    const rolesWith = (permission: Permission) => Object.values(UserRole).filter((role) => hasPermission(role, permission)).sort();
    const nissan = ['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'];
    expect(rolesWith(Permission.DealerApplicationsReview)).toEqual(nissan);
    expect(rolesWith(Permission.DealerPurchasingControl)).toEqual(nissan);
  });

  it('keeps Nissan staff to dealer review', () => {
    for (const role of ['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'] as const) {
      expect(permissionsOf(role)).toEqual(
        [
          Permission.DealersRead,
          Permission.DealerApplicationsReview,
          Permission.DealerPurchasingControl,
          Permission.SettingsRead,
        ].sort(),
      );
    }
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
    expect(hasPermission('DEALER', Permission.DealerPurchasingControl)).toBe(false);
  });
});
