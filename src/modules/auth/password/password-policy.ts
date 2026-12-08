/**
 * Password rules (NIST SP 800-63B): length over composition, plus a deny-list.
 * No "must contain a symbol" rules — they push users toward predictable patterns.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const COMMON_PASSWORDS = new Set([
  '123456789012',
  'password1234',
  'password123!',
  'passw0rd1234',
  'qwertyuiop12',
  'qwerty123456',
  'iloveyou1234',
  'welcome12345',
  'letmein12345',
  'administrator',
  'changeme1234',
  'autohub12345',
  'autohub2026!',
  'nissan123456',
  'nissan2026!!',
]);

export interface PasswordOwner {
  readonly email: string;
  readonly fullName: string;
}

/** Returns human-readable problems; an empty array means the password is acceptable. */
export function passwordPolicyViolations(password: string, owner: PasswordOwner): string[] {
  const problems: string[] = [];
  const lower = password.toLowerCase();
  const length = Array.from(password).length; // code points, so "é" or an emoji counts once

  if (length < PASSWORD_MIN_LENGTH) {
    problems.push(`Password must be at least ${PASSWORD_MIN_LENGTH} characters long`);
  }
  if (length > PASSWORD_MAX_LENGTH) {
    problems.push(`Password must be at most ${PASSWORD_MAX_LENGTH} characters long`);
  }
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) {
    problems.push('Password is too common or predictable');
  }

  const personalTokens = [owner.email.split('@')[0] ?? '', ...owner.fullName.split(/\s+/)]
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 3);
  if (personalTokens.some((token) => lower.includes(token))) {
    problems.push('Password must not contain your name or email address');
  }

  return problems;
}
