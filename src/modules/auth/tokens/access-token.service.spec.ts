import { decodeProtectedHeader, SignJWT, UnsecuredJWT } from 'jose';
import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { unitConfig, unitEnv } from '../../../../test/support/unit-env.js';
import { AppConfig } from '../../../config/app-config.js';
import { AccessTokenService } from './access-token.service.js';

describe('AccessTokenService', () => {
  const config = unitConfig();
  const tokens = new AccessTokenService(config);
  const claims = { userId: '0190a0b0-0000-7000-8000-000000000001', sessionId: '0190a0b0-0000-7000-8000-000000000002' };

  beforeAll(async () => {
    await tokens.onModuleInit();
  });

  it('issues an Ed25519 at+jwt that carries identifiers only', async () => {
    const { token, expiresIn } = await tokens.issue(claims);
    expect(expiresIn).toBe(900);
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'EdDSA', kid: 'unit-1', typ: 'at+jwt' });

    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub']);
    await expect(tokens.verify(token)).resolves.toEqual(claims);
  });

  it('rejects an unsigned token (alg: none)', async () => {
    const forged = new UnsecuredJWT({ sid: claims.sessionId }).setSubject(claims.userId).setIssuer(config.auth.jwtIssuer).setAudience(config.auth.jwtAudience).encode();
    await expect(tokens.verify(forged)).resolves.toBeNull();
  });

  it('rejects a token signed with a different key', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const forged = await new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'unit-1', typ: 'at+jwt' })
      .setSubject(claims.userId)
      .setIssuer(config.auth.jwtIssuer)
      .setAudience(config.auth.jwtAudience)
      .setIssuedAt()
      .setJti('x')
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(tokens.verify(forged)).resolves.toBeNull();
  });

  it('rejects a token whose payload was edited', async () => {
    const { token } = await tokens.issue(claims);
    const [header, , signature] = token.split('.');
    const payload = Buffer.from(JSON.stringify({ sub: 'someone-else', sid: claims.sessionId })).toString('base64url');
    await expect(tokens.verify(`${header}.${payload}.${signature}`)).resolves.toBeNull();
  });

  it('rejects a token for another audience', async () => {
    const other = new AccessTokenService(unitConfig({ JWT_AUDIENCE: 'another-app' }));
    await other.onModuleInit();
    const { token } = await other.issue(claims);
    await expect(tokens.verify(token)).resolves.toBeNull();
  });

  it('rejects garbage', async () => {
    await expect(tokens.verify('not-a-jwt')).resolves.toBeNull();
  });

  it('refuses to start when the private and public keys are not a pair', async () => {
    const mismatched = new AccessTokenService(unitConfig({ JWT_PUBLIC_KEY: unitEnv()['JWT_PUBLIC_KEY'] }));
    await expect(mismatched.onModuleInit()).rejects.toThrow(/do not form a key pair/);
  });

  it('keeps tokens from the previous key valid during a rotation, and only those', async () => {
    const oldEnv = unitEnv({ JWT_KEY_ID: 'key-2026-11' });
    const oldTokens = new AccessTokenService(AppConfig.fromEnv(oldEnv));
    await oldTokens.onModuleInit();
    const { token } = await oldTokens.issue(claims);

    const rotated = new AccessTokenService(
      unitConfig({ JWT_KEY_ID: 'key-2026-12', JWT_PREVIOUS_KEY_ID: 'key-2026-11', JWT_PREVIOUS_PUBLIC_KEY: oldEnv['JWT_PUBLIC_KEY'] }),
    );
    await rotated.onModuleInit();
    await expect(rotated.verify(token)).resolves.toEqual(claims);
    await expect(rotated.verify((await rotated.issue(claims)).token)).resolves.toEqual(claims);

    // Without the previous key (rotation finished) the old token is refused.
    const finished = new AccessTokenService(unitConfig({ JWT_KEY_ID: 'key-2026-12' }));
    await finished.onModuleInit();
    await expect(finished.verify(token)).resolves.toBeNull();
  });
});
