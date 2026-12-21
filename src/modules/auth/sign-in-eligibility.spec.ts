import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SUSPENDED_MESSAGE,
  DEALERSHIP_SUSPENDED_MESSAGE,
  signInBlockReason,
  suspendedSignInMessage,
} from './sign-in-eligibility.js';

describe('sign-in eligibility', () => {
  it('tells a suspended account or dealership why it cannot sign in', () => {
    expect(
      suspendedSignInMessage({
        status: 'SUSPENDED',
        role: 'HEIWA_AUTO',
        dealer: null,
      }),
    ).toBe(ACCOUNT_SUSPENDED_MESSAGE);
    expect(
      suspendedSignInMessage({
        status: 'SUSPENDED',
        role: 'DEALER',
        dealer: { status: 'SUSPENDED' },
      }),
    ).toBe(ACCOUNT_SUSPENDED_MESSAGE);
    expect(
      suspendedSignInMessage({
        status: 'ACTIVE',
        role: 'DEALER',
        dealer: { status: 'SUSPENDED' },
      }),
    ).toBe(DEALERSHIP_SUSPENDED_MESSAGE);
  });

  it('keeps the generic error for other blocks and allows eligible accounts', () => {
    const pending = {
      status: 'PENDING_ACTIVATION',
      role: 'DEALER',
      dealer: { status: 'APPROVED' },
    } as const;
    expect(signInBlockReason(pending)).toBe('account_not_active');
    expect(suspendedSignInMessage(pending)).toBeNull();

    const active = {
      status: 'ACTIVE',
      role: 'DEALER',
      dealer: { status: 'APPROVED' },
    } as const;
    expect(signInBlockReason(active)).toBeNull();
    expect(suspendedSignInMessage(active)).toBeNull();
  });
});
