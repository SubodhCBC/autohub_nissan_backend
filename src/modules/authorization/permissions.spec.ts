import { describe, expect, it } from 'vitest';
import { UserRole } from '../../generated/prisma/enums.js';
import { hasPermission, Permission, permissionsOf, ROLE_PERMISSIONS } from './permissions.js';

describe('permission matrix', () => {
  it('defines permissions for every role', () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(Object.values(UserRole).sort());
  });

  it('keeps the read-only auditor read-only', () => {
    const writes = permissionsOf('READONLY_AUDITOR').filter((p) => !/:(read|browse|view|export)/.test(p) && !p.endsWith(':read-all'));
    expect(writes).toEqual([]);
  });

  it('keeps an applicant out of everything but the application itself', () => {
    expect(permissionsOf('DEALER_APPLICANT')).toEqual([Permission.DealerApplicationSubmit, Permission.TermsAccept].sort());
  });

  it('lets only AutoHub staff manage platform users and read the audit log', () => {
    const rolesWith = (permission: Permission) => Object.values(UserRole).filter((role) => hasPermission(role, permission)).sort();
    expect(rolesWith(Permission.UsersManage)).toEqual(['AUTOHUB_ADMIN']);
    expect(rolesWith(Permission.AuditRead)).toEqual(['AUTOHUB_ADMIN', 'READONLY_AUDITOR']);
  });

  it('never gives dealers cross-dealer or pricing-control powers', () => {
    for (const role of ['DEALER_USER', 'DEALER_ADMIN'] as const) {
      expect(hasPermission(role, Permission.OrdersReadAll)).toBe(false);
      expect(hasPermission(role, Permission.PricingZonesAssign)).toBe(false);
      expect(hasPermission(role, Permission.AuditRead)).toBe(false);
    }
  });
});
