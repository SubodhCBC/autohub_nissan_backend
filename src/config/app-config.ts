import { parseEnv, type Env } from './env.schema.js';

/**
 * Typed, immutable application configuration, grouped by concern.
 *
 * Injected everywhere as `AppConfig` (a class token, so no `@Inject()` strings).
 * Build it with `AppConfig.fromEnv(process.env)`; tests pass their own env.
 */
export class AppConfig {
  readonly isProduction: boolean;

  readonly http: {
    readonly port: number;
    readonly corsAllowedOrigins: readonly string[];
    readonly trustProxyHops: number;
    readonly frontDoorId: string | undefined;
    readonly apiDocsEnabled: boolean;
  };

  readonly logLevel: Env['LOG_LEVEL'];

  readonly database: {
    readonly url: string;
    readonly poolMax: number;
    readonly authUrl: string;
    readonly authPoolMax: number;
  };

  readonly auth: {
    readonly jwtPrivateKeyPem: string;
    readonly jwtPublicKeyPem: string;
    readonly jwtKeyId: string;
    /** Previous verification key during a rotation (tokens it signed stay valid until they expire). */
    readonly jwtPreviousKey: { readonly keyId: string; readonly publicKeyPem: string } | undefined;
    readonly jwtIssuer: string;
    readonly jwtAudience: string;
    readonly accessTokenTtlSeconds: number;
    readonly sessionIdleTimeoutMs: number;
    readonly sessionAbsoluteTimeoutMs: number;
    readonly cookieSecure: boolean;
    readonly mfaIssuer: string;
  };

  readonly crypto: {
    readonly passwordPepper: Buffer;
    readonly tokenHashKey: Buffer;
    readonly fieldEncryptionKey: Buffer;
  };

  readonly storage: {
    readonly accountUrl: string | undefined;
    readonly connectionString: string | undefined;
    readonly quarantineContainer: string;
    readonly cleanContainer: string;
    readonly uploadMaxBytes: number;
    readonly malwareScanMode: Env['MALWARE_SCAN_MODE'];
    readonly scanWebhookSecret: string | undefined;
  };

  readonly azure: {
    /** User-assigned managed identity; undefined means system-assigned. */
    readonly managedIdentityClientId: string | undefined;
  };

  readonly mail: {
    readonly transport: Env['MAIL_TRANSPORT'];
    readonly from: string;
    readonly acsEndpoint: string | undefined;
  };

  private constructor(env: Env) {
    this.isProduction = env.NODE_ENV === 'production';
    this.logLevel = env.LOG_LEVEL;

    this.http = {
      port: env.PORT,
      corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
      trustProxyHops: env.TRUST_PROXY_HOPS,
      frontDoorId: env.FRONT_DOOR_ID,
      apiDocsEnabled: env.API_DOCS_ENABLED,
    };

    this.database = {
      url: env.DATABASE_URL,
      poolMax: env.DATABASE_POOL_MAX,
      authUrl: env.AUTH_DATABASE_URL,
      authPoolMax: env.AUTH_DATABASE_POOL_MAX,
    };

    this.auth = {
      jwtPrivateKeyPem: env.JWT_PRIVATE_KEY,
      jwtPublicKeyPem: env.JWT_PUBLIC_KEY,
      jwtKeyId: env.JWT_KEY_ID,
      jwtPreviousKey:
        env.JWT_PREVIOUS_KEY_ID && env.JWT_PREVIOUS_PUBLIC_KEY
          ? { keyId: env.JWT_PREVIOUS_KEY_ID, publicKeyPem: env.JWT_PREVIOUS_PUBLIC_KEY }
          : undefined,
      jwtIssuer: env.JWT_ISSUER,
      jwtAudience: env.JWT_AUDIENCE,
      accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
      sessionIdleTimeoutMs: env.SESSION_IDLE_TIMEOUT_MINUTES * 60_000,
      sessionAbsoluteTimeoutMs: env.SESSION_ABSOLUTE_TIMEOUT_HOURS * 3_600_000,
      cookieSecure: env.COOKIE_SECURE,
      mfaIssuer: env.MFA_ISSUER,
    };

    this.crypto = {
      passwordPepper: Buffer.from(env.PASSWORD_PEPPER, 'base64'),
      tokenHashKey: Buffer.from(env.TOKEN_HASH_KEY, 'base64'),
      fieldEncryptionKey: Buffer.from(env.FIELD_ENCRYPTION_KEY, 'base64'),
    };

    this.storage = {
      accountUrl: env.AZURE_STORAGE_ACCOUNT_URL,
      connectionString: env.AZURE_STORAGE_CONNECTION_STRING,
      quarantineContainer: env.STORAGE_CONTAINER_QUARANTINE,
      cleanContainer: env.STORAGE_CONTAINER_CLEAN,
      uploadMaxBytes: env.UPLOAD_MAX_BYTES,
      malwareScanMode: env.MALWARE_SCAN_MODE,
      scanWebhookSecret: env.SCAN_WEBHOOK_SECRET,
    };

    this.azure = { managedIdentityClientId: env.AZURE_CLIENT_ID };

    this.mail = { transport: env.MAIL_TRANSPORT, from: env.MAIL_FROM, acsEndpoint: env.ACS_ENDPOINT };

    Object.freeze(this);
  }

  static fromEnv(source: NodeJS.ProcessEnv): AppConfig {
    return new AppConfig(parseEnv(source));
  }
}
