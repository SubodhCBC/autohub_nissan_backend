import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { AppConfig } from '../../config/app-config.js';

/** Domain separation: the same value hashed for two purposes never collides. */
export type TokenPurpose =
  | 'refresh-token'
  | 'challenge-token'
  | 'password-reset-otp'
  | 'login-otp';

/**
 * Keyed hashing (HMAC-SHA256) for every secret we must look up later:
 * refresh tokens, challenge tokens, emailed sign-in and password-reset codes.
 *
 * A database dump alone is useless to an attacker: without TOKEN_HASH_KEY
 * (kept in Key Vault) even a 6-digit OTP cannot be brute-forced offline.
 * The output is deterministic, so it can be used as a unique lookup key.
 */
@Injectable()
export class TokenHasher {
  private readonly key: Buffer;

  constructor(config: AppConfig) {
    this.key = config.crypto.tokenHashKey;
  }

  hash(purpose: TokenPurpose, value: string): string {
    return createHmac('sha256', this.key).update(purpose).update('\0').update(value).digest('hex');
  }
}
