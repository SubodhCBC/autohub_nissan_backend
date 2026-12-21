import { describe, expect, it } from 'vitest';
import { toUserDetailResponse, toUserRoleCountsResponse } from './user.response.js';
import type { UserDetailRecord } from './users.repository.js';

describe('user responses', () => {
  it('lists every role in display order with zero counts and a total', () => {
    const res = toUserRoleCountsResponse(
      new Map([
        ['DEALER', 46],
        ['AUTOHUB_ADMIN', 4],
      ]),
    );
    expect(res.all).toBe(50);
    expect(res.items).toEqual([
      { role: 'AUTOHUB_ADMIN', label: 'Autohub Administrator', count: 4 },
      { role: 'READONLY_AUDITOR', label: 'Read-only Auditor', count: 0 },
      { role: 'HEIWA_AUTO', label: 'Heiwa Auto', count: 0 },
      { role: 'DEALER', label: 'Dealer', count: 46 },
      { role: 'NISSAN_FINANCIAL_SERVICES', label: 'Nissan Financial Services', count: 0 },
      { role: 'NISSAN_NZ', label: 'Nissan New Zealand', count: 0 },
    ]);
  });

  it('maps the dealership to id and legalTradingName, or null', () => {
    const base = {
      id: 'u1',
      email: 'a@x.test',
      fullName: 'A',
      role: 'DEALER',
      status: 'ACTIVE',
      dealerId: 'd1',
      lastLoginAt: null,
      createdAt: new Date(0),
    } as const;
    const withDealer = toUserDetailResponse({ ...base, dealer: { id: 'd1', legalName: 'Acme Motors' } } as UserDetailRecord);
    expect(withDealer.dealer).toEqual({ id: 'd1', legalTradingName: 'Acme Motors' });
    expect(withDealer).not.toHaveProperty('dealer.legalName');

    const platform = toUserDetailResponse({ ...base, role: 'HEIWA_AUTO', dealerId: null, dealer: null } as UserDetailRecord);
    expect(platform.dealer).toBeNull();
  });
});
