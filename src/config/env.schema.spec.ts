import { describe, expect, it } from 'vitest';
import { productionEnv, unitEnv } from '../../test/support/unit-env.js';
import { parseEnv } from './env.schema.js';

describe('parseEnv', () => {
  it('accepts a complete development environment and applies safe defaults', () => {
    const env = parseEnv(unitEnv());
    expect(env).toMatchObject({
      PORT: 4000,
      COOKIE_SECURE: true,
      COOKIE_SAME_SITE: 'strict',
      API_DOCS_ENABLED: false,
      MALWARE_SCAN_MODE: 'defender',
      UPLOAD_MAX_BYTES: 15 * 1024 * 1024,
    });
  });

  it('rejects weak secrets without echoing their value', () => {
    const attempt = () => parseEnv(unitEnv({ PASSWORD_PEPPER: 'c2hvcnQtc2VjcmV0' }));
    expect(attempt).toThrow(/PASSWORD_PEPPER: must be at least 32 random bytes/);
    expect(attempt).not.toThrow(/c2hvcnQtc2VjcmV0/);
  });

  it('requires an AES-256 field-encryption key of exactly 32 bytes', () => {
    expect(() => parseEnv(unitEnv({ FIELD_ENCRYPTION_KEY: Buffer.alloc(48).toString('base64') }))).toThrow(/FIELD_ENCRYPTION_KEY/);
  });

  it('requires exactly one way to reach Blob Storage', () => {
    expect(() => parseEnv(unitEnv({ AZURE_STORAGE_CONNECTION_STRING: undefined }))).toThrow(/set exactly one/);
  });

  it('accepts a complete production environment (the app can boot with NODE_ENV=production)', () => {
    expect(parseEnv(productionEnv())).toMatchObject({ NODE_ENV: 'production', MAIL_TRANSPORT: 'acs' });
  });

  it('refuses console mail in production', () => {
    expect(() => parseEnv(productionEnv({ MAIL_TRANSPORT: 'log' }))).toThrow(/MAIL_TRANSPORT: console mail is not allowed/);
  });

  it('requires an ACS endpoint for the acs transport', () => {
    expect(() => parseEnv(unitEnv({ MAIL_TRANSPORT: 'acs' }))).toThrow(/ACS_ENDPOINT: is required/);
  });

  it('requires production to know the real client IP (Front Door or proxy hops)', () => {
    expect(() => parseEnv(productionEnv({ FRONT_DOOR_ID: undefined }))).toThrow(/FRONT_DOOR_ID: set FRONT_DOOR_ID/);
    expect(parseEnv(productionEnv({ FRONT_DOOR_ID: undefined, TRUST_PROXY_HOPS: '1' })).TRUST_PROXY_HOPS).toBe(1);
  });

  it('allows a cross-site refresh cookie only when it is Secure', () => {
    expect(() => parseEnv(unitEnv({ COOKIE_SAME_SITE: 'none', COOKIE_SECURE: 'false' }))).toThrow(
      /COOKIE_SAME_SITE: none requires COOKIE_SECURE=true/,
    );
    expect(parseEnv(productionEnv({ COOKIE_SAME_SITE: 'none' })).COOKIE_SAME_SITE).toBe('none');
    expect(() => parseEnv(unitEnv({ COOKIE_SAME_SITE: 'relaxed' }))).toThrow(/COOKIE_SAME_SITE/);
  });

  it.each([
    ['AZURE_STORAGE_CONNECTION_STRING', { AZURE_STORAGE_ACCOUNT_URL: undefined, AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true' }],
    ['MALWARE_SCAN_MODE', { MALWARE_SCAN_MODE: 'dev-bypass' }],
    ['COOKIE_SECURE', { COOKIE_SECURE: 'false' }],
    ['API_DOCS_ENABLED', { API_DOCS_ENABLED: 'true' }],
    ['CORS_ALLOWED_ORIGINS', { CORS_ALLOWED_ORIGINS: 'http://portal.autohub.test' }],
    ['CORS_ALLOWED_ORIGINS', { CORS_ALLOWED_ORIGINS: 'https://portal.autohub.test,https://localhost:3000' }],
    ['DATABASE_URL', { DATABASE_URL: 'postgresql://app:app@db.autohub.test:5432/autohub' }],
    ['SCAN_WEBHOOK_SECRET', { SCAN_WEBHOOK_SECRET: undefined }],
    ['DEV_FIXED_OTP', { DEV_FIXED_OTP: '111111' }],
  ])('refuses development-only setting %s in production', (variable, overrides) => {
    expect(() => parseEnv(productionEnv(overrides))).toThrow(new RegExp(`${variable}:`));
  });
});
