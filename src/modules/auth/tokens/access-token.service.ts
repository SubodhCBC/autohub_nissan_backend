import { Injectable, type OnModuleInit } from '@nestjs/common';
import { importPKCS8, importSPKI, jwtVerify, SignJWT, type CryptoKey } from 'jose';
import { randomUUID } from 'node:crypto';
import { AppConfig } from '../../../config/app-config.js';

const ALGORITHM = 'EdDSA'; // Ed25519
const TOKEN_TYPE = 'at+jwt'; // RFC 9068 — stops other JWT types being replayed as access tokens
const JWT_ISSUER = 'autohub-api';
const JWT_AUDIENCE = 'autohub-portal';

export interface AccessTokenClaims {
  readonly userId: string;
  readonly sessionId: string;
}

export interface IssuedAccessToken {
  readonly token: string;
  readonly expiresIn: number;
}

/**
 * Short-lived access tokens (15 min default), signed with Ed25519.
 *
 * Tokens carry identifiers only (`sub`, `sid`) — never roles or permissions.
 * The authentication guard reloads the session and user on every request, so
 * logout, suspension and role changes apply immediately.
 */
@Injectable()
export class AccessTokenService implements OnModuleInit {
  private privateKey!: CryptoKey;
  private publicKey!: CryptoKey;

  constructor(private readonly config: AppConfig) {}

  async onModuleInit(): Promise<void> {
    const { jwtPrivateKeyPem, jwtPublicKeyPem } = this.config.auth;
    this.privateKey = await importPKCS8(jwtPrivateKeyPem, ALGORITHM);
    this.publicKey = await importSPKI(jwtPublicKeyPem, ALGORITHM);
    await this.assertKeyPairMatches();
  }

  async issue({ userId, sessionId }: AccessTokenClaims): Promise<IssuedAccessToken> {
    const { accessTokenTtlSeconds } = this.config.auth;
    const token = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: ALGORITHM, typ: TOKEN_TYPE })
      .setSubject(userId)
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime(`${accessTokenTtlSeconds}s`)
      .sign(this.privateKey);
    return { token, expiresIn: accessTokenTtlSeconds };
  }

  /** Returns the claims of a valid token, or null for anything invalid, expired or forged. */
  async verify(token: string): Promise<AccessTokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        algorithms: [ALGORITHM], // never trust the header's `alg` (no `none`, no HS/RS confusion)
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        typ: TOKEN_TYPE,
        requiredClaims: ['sub', 'sid', 'iat', 'exp', 'jti'],
        clockTolerance: 5,
      });
      if (typeof payload.sub !== 'string' || typeof payload['sid'] !== 'string') return null;
      return { userId: payload.sub, sessionId: payload['sid'] };
    } catch {
      return null;
    }
  }

  /**
   * Fails startup if JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are not a pair.
   * Otherwise the app would boot fine and then reject every token it issues.
   */
  private async assertKeyPairMatches(): Promise<void> {
    const probe = await this.issue({ userId: randomUUID(), sessionId: randomUUID() });
    if (!(await this.verify(probe.token))) {
      throw new Error('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY do not form a key pair');
    }
  }
}
