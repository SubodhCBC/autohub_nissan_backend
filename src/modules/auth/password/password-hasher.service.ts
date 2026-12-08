import { Injectable, type OnModuleInit } from '@nestjs/common';
import { argon2id, hash, needsRehash, verify } from 'argon2';
import { generateOpaqueToken } from '../../../common/crypto/random.js';
import { AppConfig } from '../../../config/app-config.js';

/** OWASP Password Storage Cheat Sheet baseline for argon2id. */
const ARGON2_PARAMS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

/**
 * argon2id password hashing with a server-side pepper (PASSWORD_PEPPER, kept
 * in Key Vault): a leaked database alone cannot be cracked offline.
 */
@Injectable()
export class PasswordHasher implements OnModuleInit {
  private readonly pepper: Buffer;
  private dummyHash = '';

  constructor(config: AppConfig) {
    this.pepper = config.crypto.passwordPepper;
  }

  async onModuleInit(): Promise<void> {
    // Verified against when an account has no password (unknown email,
    // invited user), so every sign-in costs the same time.
    this.dummyHash = await this.hash(generateOpaqueToken());
  }

  hash(password: string): Promise<string> {
    return hash(password, { type: argon2id, ...ARGON2_PARAMS, secret: this.pepper });
  }

  /**
   * Constant-effort check: always runs one argon2 verification, even when
   * `passwordHash` is null, so response time does not reveal which emails exist.
   */
  async verify(password: string, passwordHash: string | null): Promise<boolean> {
    try {
      const matches = await verify(passwordHash ?? this.dummyHash, password, { secret: this.pepper });
      return matches && passwordHash !== null;
    } catch {
      return false; // malformed hash: treat as a mismatch, never as a 500
    }
  }

  needsRehash(passwordHash: string): boolean {
    return needsRehash(passwordHash, ARGON2_PARAMS);
  }
}
