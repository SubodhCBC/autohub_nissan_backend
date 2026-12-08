import { ConflictException, Injectable } from '@nestjs/common';
import { generateSecret, generateURI, verify } from 'otplib';
import { FieldEncryption } from '../../../common/crypto/field-encryption.service.js';
import { generateRecoveryCode } from '../../../common/crypto/random.js';
import { TokenHasher } from '../../../common/crypto/token-hasher.service.js';
import { AppConfig } from '../../../config/app-config.js';
import type { Tx } from '../../../database/database.service.js';

const RECOVERY_CODE_COUNT = 10;
/** Accept the previous/next 30-second step to tolerate small clock drift. */
const TOTP_TOLERANCE_SECONDS = 30;
const TOTP_PATTERN = /^\d{6}$/;
const RECOVERY_CODE_PATTERN = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

export type MfaMethod = 'totp' | 'recovery-code';

/** The user fields MFA needs; `mfaEnabledAt` is the single source of truth for "enrolled". */
export interface MfaUser {
  readonly id: string;
  readonly email: string;
  readonly mfaEnabledAt: Date | null;
}

export interface MfaEnrollment {
  /** Base32 secret, for manual entry into an authenticator app. */
  readonly secret: string;
  /** `otpauth://` URI — render as a QR code on the client. */
  readonly otpauthUri: string;
}

/**
 * TOTP (RFC 6238) second factor with single-use recovery codes.
 *
 * - The TOTP secret is encrypted at rest (AES-256-GCM, bound to the user id).
 * - Every accepted code advances `lastUsedTimeStep`, so a code can never be
 *   replayed — not even within its own 30-second window.
 * - Recovery codes are stored as HMACs and deleted/replaced as a set.
 */
@Injectable()
export class MfaService {
  constructor(
    private readonly config: AppConfig,
    private readonly encryption: FieldEncryption,
    private readonly hasher: TokenHasher,
  ) {}

  /** Creates (or replaces) a pending factor. Fails if MFA is already enabled. */
  async beginEnrollment(tx: Tx, user: MfaUser): Promise<MfaEnrollment> {
    if (user.mfaEnabledAt) throw new ConflictException('MFA is already enabled for this account');

    const secret = generateSecret({ length: 20 });
    const secretCiphertext = this.encryption.encrypt(secret, user.id);
    await tx.mfaFactor.upsert({
      where: { userId: user.id },
      create: { userId: user.id, secretCiphertext },
      update: { secretCiphertext, lastUsedTimeStep: null },
    });

    return {
      secret,
      otpauthUri: generateURI({ issuer: this.config.auth.mfaIssuer, label: user.email, secret }),
    };
  }

  /**
   * Activates the pending factor when `code` is valid and returns the plaintext
   * recovery codes (shown to the user exactly once). Returns null for a wrong code.
   */
  async confirmEnrollment(tx: Tx, user: MfaUser, code: string): Promise<string[] | null> {
    if (user.mfaEnabledAt) return null;
    const factor = await tx.mfaFactor.findUnique({ where: { userId: user.id } });
    if (!factor) return null;

    const timeStep = await this.verifyTotp(factor.secretCiphertext, user.id, code, null);
    if (timeStep === null) return null;

    await tx.mfaFactor.update({ where: { userId: user.id }, data: { lastUsedTimeStep: timeStep } });
    await tx.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date() } });
    return this.replaceRecoveryCodes(tx, user.id);
  }

  /** Verifies a TOTP code or a recovery code. Returns the method used, or null. */
  async verify(tx: Tx, user: MfaUser, rawCode: string): Promise<MfaMethod | null> {
    if (!user.mfaEnabledAt) return null;
    const userId = user.id;
    const factor = await tx.mfaFactor.findUnique({ where: { userId } });
    if (!factor) return null;

    const code = rawCode.trim().toUpperCase().replace(/\s+/g, '');
    if (RECOVERY_CODE_PATTERN.test(code)) {
      return (await this.consumeRecoveryCode(tx, userId, code)) ? 'recovery-code' : null;
    }

    const timeStep = await this.verifyTotp(factor.secretCiphertext, userId, code, factor.lastUsedTimeStep);
    if (timeStep === null) return null;

    // Conditional write: two concurrent requests with the same code cannot both succeed.
    const { count } = await tx.mfaFactor.updateMany({
      where: {
        userId,
        OR: [{ lastUsedTimeStep: null }, { lastUsedTimeStep: { lt: timeStep } }],
      },
      data: { lastUsedTimeStep: timeStep },
    });
    return count === 1 ? 'totp' : null;
  }

  /** Returns the matched RFC 6238 time step, or null. */
  private async verifyTotp(
    secretCiphertext: string,
    userId: string,
    code: string,
    lastUsedTimeStep: number | null,
  ): Promise<number | null> {
    if (!TOTP_PATTERN.test(code)) return null;
    const secret = this.encryption.decrypt(secretCiphertext, userId);
    const result = await verify({
      secret,
      token: code,
      epochTolerance: TOTP_TOLERANCE_SECONDS,
      ...(lastUsedTimeStep === null ? {} : { afterTimeStep: lastUsedTimeStep }),
    });
    return result.valid && 'timeStep' in result ? result.timeStep : null;
  }

  private async consumeRecoveryCode(tx: Tx, userId: string, code: string): Promise<boolean> {
    const { count } = await tx.mfaRecoveryCode.updateMany({
      where: { userId, codeHash: this.hasher.hash('recovery-code', code), usedAt: null },
      data: { usedAt: new Date() },
    });
    return count === 1;
  }

  private async replaceRecoveryCodes(tx: Tx, userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    await tx.mfaRecoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: this.hasher.hash('recovery-code', code) })),
    });
    return codes;
  }
}
