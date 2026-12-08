import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AppConfig } from '../../src/config/app-config.js';

const key = () => randomBytes(32).toString('base64');
const pem = (value: string) => Buffer.from(value).toString('base64');

/** A complete, valid development environment with freshly generated secrets. No I/O. */
export function unitEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    NODE_ENV: 'development',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    DATABASE_URL: 'postgresql://app:app@127.0.0.1:5432/autohub',
    AUTH_DATABASE_URL: 'postgresql://auth:auth@127.0.0.1:5432/autohub',
    JWT_PRIVATE_KEY: pem(privateKey),
    JWT_PUBLIC_KEY: pem(publicKey),
    JWT_KEY_ID: 'unit-1',
    JWT_ISSUER: 'https://api.autohub.test',
    JWT_AUDIENCE: 'autohub-web',
    PASSWORD_PEPPER: key(),
    TOKEN_HASH_KEY: key(),
    FIELD_ENCRYPTION_KEY: key(),
    AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
    MAIL_FROM: 'no-reply@autohub.test',
    ...overrides,
  };
}

/** A valid production environment (the strictest rules apply). */
export function productionEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return unitEnv({
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://portal.autohub.test',
    DATABASE_URL: 'postgresql://app:app@db.autohub.test:5432/autohub?sslmode=require',
    AUTH_DATABASE_URL: 'postgresql://auth:auth@db.autohub.test:5432/autohub?sslmode=require',
    AZURE_STORAGE_CONNECTION_STRING: undefined,
    AZURE_STORAGE_ACCOUNT_URL: 'https://autohubfiles.blob.core.windows.net',
    FRONT_DOOR_ID: '3f1c9a52-7d2e-4b8a-9c41-0e5f6a7b8c9d',
    SCAN_WEBHOOK_SECRET: key(),
    MAIL_TRANSPORT: 'acs',
    ACS_ENDPOINT: 'https://autohub-mail.communication.azure.com',
    ...overrides,
  });
}

export function unitConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return AppConfig.fromEnv(unitEnv(overrides));
}
