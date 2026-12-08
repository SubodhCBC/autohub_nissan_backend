import { describe, expect, it } from 'vitest';
import { passwordPolicyViolations } from './password-policy.js';

describe('passwordPolicyViolations', () => {
  const owner = { email: 'kenji.sato@dealer.example', fullName: 'Kenji Sato' };

  it('accepts a long passphrase', () => {
    expect(passwordPolicyViolations('violet-harbour-lantern-77', owner)).toEqual([]);
  });

  it('counts characters, not bytes', () => {
    expect(passwordPolicyViolations('ñ'.repeat(11), owner)).toContain('Password must be at least 12 characters long');
    expect(passwordPolicyViolations('🚗🚙🚕🛻🚓🚑🚒🚐🚚🚛🚜🏎️', owner)).toEqual([]);
  });

  it('rejects short and overlong passwords', () => {
    expect(passwordPolicyViolations('short-pass', owner)).toHaveLength(1);
    expect(passwordPolicyViolations('x'.repeat(64) + 'y'.repeat(65), owner)).toContain('Password must be at most 128 characters long');
  });

  it.each(['Password1234', 'nissan2026!!', 'aaaaaaaaaaaaaa'])('rejects the predictable password %s', (password) => {
    expect(passwordPolicyViolations(password, owner)).toContain('Password is too common or predictable');
  });

  it('rejects a password containing the user’s name or email', () => {
    expect(passwordPolicyViolations('my-name-is-kenji-ok', owner)).toContain('Password must not contain your name or email address');
    expect(passwordPolicyViolations('KENJI.SATO-forever', owner)).toContain('Password must not contain your name or email address');
  });
});
