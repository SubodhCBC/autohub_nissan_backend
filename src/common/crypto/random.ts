import { randomBytes, randomInt } from 'node:crypto';

/** An unguessable opaque token (256 bits by default), URL-safe. */
export function generateOpaqueToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

/** A uniformly random numeric code, e.g. an emailed 6-digit OTP. */
export function generateNumericCode(digits = 6): string {
  return Array.from({ length: digits }, () => randomInt(0, 10)).join('');
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity

/** A human-friendly recovery code: 4 groups of 4 (80 bits), e.g. `K7PD-3WQX-9MZT-H2RB`. */
export function generateRecoveryCode(): string {
  const chars = Array.from({ length: 16 }, () => RECOVERY_ALPHABET[randomInt(0, RECOVERY_ALPHABET.length)]);
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
}
