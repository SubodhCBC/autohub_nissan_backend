import { decodeProtectedHeader, importPKCS8, SignJWT, UnsecuredJWT } from 'jose';
import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { unitConfig, unitEnv } from '../../../../test/support/unit-env.js';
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
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'EdDSA', typ: 'at+jwt' });

    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub']);
    await expect(tokens.verify(token)).resolves.toEqual(claims);
  });

  it('rejects an unsigned token (alg: none)', async () => {
    const forged = new UnsecuredJWT({ sid: claims.sessionId })
      .setSubject(claims.userId)
      .setIssuer('autohub-api')
      .setAudience('autohub-portal')
      .encode();
    await expect(tokens.verify(forged)).resolves.toBeNull();
  });

  it('rejects a token signed with a different key', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const forged = await new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
      .setSubject(claims.userId)
      .setIssuer('autohub-api')
      .setAudience('autohub-portal')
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
    const privateKey = await importPKCS8(config.auth.jwtPrivateKeyPem, 'EdDSA');
    const wrongAud = await new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
      .setSubject(claims.userId)
      .setIssuer('autohub-api')
      .setAudience('another-app')
      .setIssuedAt()
      .setJti('x')
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(tokens.verify(wrongAud)).resolves.toBeNull();
  });

  it('rejects garbage', async () => {
    await expect(tokens.verify('not-a-jwt')).resolves.toBeNull();
  });

  it('refuses to start when the private and public keys are not a pair', async () => {
    const mismatched = new AccessTokenService(unitConfig({ JWT_PUBLIC_KEY: unitEnv()['JWT_PUBLIC_KEY'] }));
    await expect(mismatched.onModuleInit()).rejects.toThrow(/do not form a key pair/);
  });
});
