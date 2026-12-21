import { z } from 'zod';

/**
 * Single source of truth for every environment variable the API reads.
 *
 * Rules enforced here (the app refuses to start otherwise):
 *  - secrets have a minimum strength (32 random bytes, valid PEM keys);
 *  - development-only conveniences (console mail, scan bypass, Azurite
 *    connection strings, insecure cookies, API docs) are rejected in production;
 *  - production must know how to find the real client IP (Front Door or proxy
 *    hops), otherwise every anonymous caller would share one rate-limit bucket.
 *
 * Error messages name the variable but never echo its value.
 */

const csv = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const bool = z.stringbool();

/** 32+ bytes of entropy, base64 encoded. */
const secretKey = z
  .string()
  .min(1)
  .refine((value) => Buffer.from(value, 'base64').length >= 32, {
    message: 'must be at least 32 random bytes, base64 encoded',
  });

/** A PEM document, base64 encoded so it fits on one line. */
const base64Pem = (label: 'PRIVATE KEY' | 'PUBLIC KEY') =>
  z
    .string()
    .min(1)
    .transform((value) => Buffer.from(value, 'base64').toString('utf8'))
    .refine((pem) => pem.includes(`-----BEGIN ${label}-----`), {
      message: `must be a base64-encoded PEM ${label.toLowerCase()}`,
    });

const postgresUrl = z
  .string()
  .min(1)
  .refine((value) => /^postgres(ql)?:\/\//.test(value), {
    message: 'must be a postgresql:// connection string',
  });

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'log', 'debug', 'verbose']).default('log'),

    CORS_ALLOWED_ORIGINS: csv.pipe(z.array(z.url()).min(1)),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    FRONT_DOOR_ID: optionalString.pipe(z.uuid().optional()),
    API_DOCS_ENABLED: bool.default(false),

    /** PostgreSQL connection string for Prisma runtime and migrations. */
    DATABASE_URL: postgresUrl,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    JWT_PRIVATE_KEY: base64Pem('PRIVATE KEY'),
    JWT_PUBLIC_KEY: base64Pem('PUBLIC KEY'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    SESSION_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(1440).default(480),
    SESSION_ABSOLUTE_TIMEOUT_HOURS: z.coerce.number().int().min(1).max(720).default(24),
    COOKIE_SECURE: bool.default(true),
    /**
     * SameSite of the refresh cookie. `strict` (default) when the portal and the API share a site
     * (e.g. portal.example.co.nz + api.example.co.nz, or the portal proxying /api). `none` only when
     * they are on different sites; the auth routes still check the Origin header against
     * CORS_ALLOWED_ORIGINS, so CSRF protection stays.
     */
    COOKIE_SAME_SITE: z.enum(['strict', 'lax', 'none']).default('strict'),
    /**
     * TEMPORARY, development only: every emailed code (sign-in and password reset) is this
     * fixed 6-digit value instead of a random one. Remove once Azure mail (ACS) is available.
     */
    DEV_FIXED_OTP: optionalString.pipe(z.string().regex(/^\d{6}$/, { message: 'must be exactly 6 digits' }).optional()),

    PASSWORD_PEPPER: secretKey,
    TOKEN_HASH_KEY: secretKey,
    FIELD_ENCRYPTION_KEY: secretKey.refine((value) => Buffer.from(value, 'base64').length === 32, {
      message: 'must be exactly 32 bytes (AES-256), base64 encoded',
    }),

    AZURE_STORAGE_ACCOUNT_URL: optionalString.pipe(z.url({ protocol: /^https$/ }).optional()),
    AZURE_STORAGE_CONNECTION_STRING: optionalString,
    STORAGE_CONTAINER_QUARANTINE: z.string().regex(/^[a-z0-9-]{3,63}$/).default('quarantine'),
    STORAGE_CONTAINER_CLEAN: z.string().regex(/^[a-z0-9-]{3,63}$/).default('clean'),
    UPLOAD_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(50 * 1024 * 1024)
      .default(15 * 1024 * 1024),
    MALWARE_SCAN_MODE: z.enum(['defender', 'dev-bypass']).default('defender'),
    /** Shared secret Event Grid sends (as a delivery header) with Defender scan results. */
    SCAN_WEBHOOK_SECRET: optionalString.pipe(secretKey.optional()),

    /** User-assigned managed identity client id (omit for system-assigned). */
    AZURE_CLIENT_ID: optionalString.pipe(z.uuid().optional()),

    MAIL_TRANSPORT: z.enum(['log', 'acs']).default('log'),
    MAIL_FROM: z.email(),
    /** Azure Communication Services endpoint, e.g. https://<resource>.communication.azure.com */
    ACS_ENDPOINT: optionalString.pipe(z.url({ protocol: /^https$/ }).optional()),

    /**
     * Translation and column matching for the vehicle list import (/admin/upload). `none`: rules and
     * dictionaries only; cells they cannot translate stay as written, with a warning. `groq`: the
     * rest goes to Groq (cell text and headers only, never user details).
     */
    AI_PROVIDER: z.enum(['none', 'groq']).default('none'),
    GROQ_API_KEY: optionalString.pipe(z.string().min(20, { message: 'does not look like a Groq API key' }).optional()),
    GROQ_MODEL: z.string().trim().min(1).max(100).default('openai/gpt-oss-120b'),

    /** Azure Monitor / Application Insights. Read by src/instrumentation.ts before the app starts. */
    APPLICATIONINSIGHTS_CONNECTION_STRING: optionalString,
  })
  .superRefine((env, ctx) => {
    const hasAccountUrl = Boolean(env.AZURE_STORAGE_ACCOUNT_URL);
    const hasConnectionString = Boolean(env.AZURE_STORAGE_CONNECTION_STRING);
    if (hasAccountUrl === hasConnectionString) {
      ctx.addIssue({
        code: 'custom',
        path: ['AZURE_STORAGE_ACCOUNT_URL'],
        message: 'set exactly one of AZURE_STORAGE_ACCOUNT_URL or AZURE_STORAGE_CONNECTION_STRING',
      });
    }
    if (env.STORAGE_CONTAINER_QUARANTINE === env.STORAGE_CONTAINER_CLEAN) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_CONTAINER_CLEAN'],
        message: 'quarantine and clean containers must differ',
      });
    }

    if (env.MAIL_TRANSPORT === 'acs' && !env.ACS_ENDPOINT) {
      ctx.addIssue({ code: 'custom', path: ['ACS_ENDPOINT'], message: 'is required when MAIL_TRANSPORT=acs' });
    }

    if (env.AI_PROVIDER === 'groq' && !env.GROQ_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['GROQ_API_KEY'], message: 'is required when AI_PROVIDER=groq' });
    }

    if (env.COOKIE_SAME_SITE === 'none' && !env.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SAME_SITE'], message: 'none requires COOKIE_SECURE=true (browsers drop it otherwise)' });
    }

    if (env.NODE_ENV !== 'production') return;

    const forbidInProduction = (path: string, condition: boolean, message: string) => {
      if (condition) ctx.addIssue({ code: 'custom', path: [path], message });
    };
    forbidInProduction('AZURE_STORAGE_CONNECTION_STRING', hasConnectionString, 'shared-key access is not allowed in production; use AZURE_STORAGE_ACCOUNT_URL with managed identity');
    forbidInProduction('MALWARE_SCAN_MODE', env.MALWARE_SCAN_MODE !== 'defender', 'must be "defender" in production');
    forbidInProduction('MAIL_TRANSPORT', env.MAIL_TRANSPORT === 'log', 'console mail is not allowed in production');
    forbidInProduction('COOKIE_SECURE', !env.COOKIE_SECURE, 'must be true in production');
    forbidInProduction(
      'CORS_ALLOWED_ORIGINS',
      env.CORS_ALLOWED_ORIGINS.some((origin) => /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(origin)),
      'localhost origins are not allowed in production',
    );
    forbidInProduction('API_DOCS_ENABLED', env.API_DOCS_ENABLED, 'API docs must not be exposed in production');
    forbidInProduction('DEV_FIXED_OTP', Boolean(env.DEV_FIXED_OTP), 'a fixed sign-in code is not allowed in production');
    forbidInProduction('CORS_ALLOWED_ORIGINS', env.CORS_ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://')), 'production origins must use https');
    const lacksTls = (url: string) => !/[?&]sslmode=(require|verify-ca|verify-full)\b/.test(url);
    forbidInProduction('DATABASE_URL', lacksTls(env.DATABASE_URL), 'must enforce TLS (sslmode=require or stricter) in production');
    forbidInProduction(
      'FRONT_DOOR_ID',
      !env.FRONT_DOOR_ID && env.TRUST_PROXY_HOPS === 0,
      'set FRONT_DOOR_ID (or TRUST_PROXY_HOPS > 0): otherwise every anonymous client shares one rate-limit bucket',
    );
    forbidInProduction(
      'SCAN_WEBHOOK_SECRET',
      !env.SCAN_WEBHOOK_SECRET,
      'is required in production: without it uploads never leave quarantine',
    );
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Parses and validates the environment. Throws a readable error listing every
 * problem at once — without including any secret values.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;

  const problems = result.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${problems}`);
}
