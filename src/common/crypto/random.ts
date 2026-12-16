import { randomBytes, randomInt } from 'node:crypto';

/** An unguessable opaque token (256 bits by default), URL-safe. */
export function generateOpaqueToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

/** A uniformly random numeric code, e.g. an emailed 6-digit OTP. */
export function generateNumericCode(digits = 6): string {
  return Array.from({ length: digits }, () => randomInt(0, 10)).join('');
}

