import { parseEnv, type Env } from './env.schema.js';

/** How the refresh-token cookie is set (see COOKIE_SECURE / COOKIE_SAME_SITE). */
export interface RefreshCookiePolicy {
  readonly secure: boolean;
  readonly sameSite: 'strict' | 'lax' | 'none';
}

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
  };

  readonly auth: {
    readonly jwtPrivateKeyPem: string;
    readonly jwtPublicKeyPem: string;
    readonly accessTokenTtlSeconds: number;
    readonly sessionIdleTimeoutMs: number;
    readonly sessionAbsoluteTimeoutMs: number;
    readonly refreshCookie: RefreshCookiePolicy;
    /** TEMPORARY dev-only fixed emailed code (DEV_FIXED_OTP); undefined = random codes. */
    readonly devFixedOtp: string | undefined;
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

  /** Translation for the vehicle list import; `groq` carries its key and model. */
  readonly ai:
    | { readonly provider: 'none' }
    | { readonly provider: 'groq'; readonly apiKey: string; readonly model: string };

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
    };

    this.auth = {
      jwtPrivateKeyPem: env.JWT_PRIVATE_KEY,
      jwtPublicKeyPem: env.JWT_PUBLIC_KEY,
      accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
      sessionIdleTimeoutMs: env.SESSION_IDLE_TIMEOUT_MINUTES * 60_000,
      sessionAbsoluteTimeoutMs: env.SESSION_ABSOLUTE_TIMEOUT_HOURS * 3_600_000,
      refreshCookie: { secure: env.COOKIE_SECURE, sameSite: env.COOKIE_SAME_SITE },
      devFixedOtp: env.DEV_FIXED_OTP,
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

    this.ai =
      env.AI_PROVIDER === 'groq' && env.GROQ_API_KEY
        ? { provider: 'groq', apiKey: env.GROQ_API_KEY, model: env.GROQ_MODEL }
        : { provider: 'none' };

    Object.freeze(this);
  }

  static fromEnv(source: NodeJS.ProcessEnv): AppConfig {
    return new AppConfig(parseEnv(source));
  }
}
