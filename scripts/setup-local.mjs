#!/usr/bin/env node
/**
 * Local and CI database setup. Never prints a secret.
 *
 *   node scripts/setup-local.mjs env     # writes a fresh .env with random secrets (refuses to overwrite)
 *   node scripts/setup-local.mjs roles   # lets autohub_app / autohub_auth log in, with the passwords from .env
 *   node scripts/setup-local.mjs neon    # points .env at a Neon dev branch from ONE owner URL (see setupNeon)
 *
 * `roles` runs only against a database on localhost / 127.0.0.1 or a Neon
 * development branch (*.neon.tech). Deployed
 * environments use managed identities or Key Vault secrets, set up by their
 * own infrastructure, never by this script.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import pg from 'pg';

const command = process.argv[2];
const password = () => randomBytes(24).toString('base64url');
const key32 = () => randomBytes(32).toString('base64');
const base64 = (value) => Buffer.from(value).toString('base64');

function writeEnv() {
  if (existsSync('.env')) {
    console.error('.env already exists; not overwriting it.');
    process.exit(1);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const [owner, app, auth] = [password(), password(), password()];
  const db = (user, pw) => `postgresql://${user}:${pw}@127.0.0.1:15432/autohub`;
  const lines = {
    NODE_ENV: 'development',
    PORT: '4000',
    LOG_LEVEL: 'warn',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    TRUST_PROXY_HOPS: '0',
    API_DOCS_ENABLED: 'true',
    LOCAL_POSTGRES_PASSWORD: owner,
    DATABASE_URL: db('autohub_app', app),
    AUTH_DATABASE_URL: db('autohub_auth', auth),
    MIGRATION_DATABASE_URL: db('autohub_owner', owner),
    JWT_PRIVATE_KEY: base64(privateKey),
    JWT_PUBLIC_KEY: base64(publicKey),
    JWT_KEY_ID: 'local-1',
    JWT_ISSUER: 'https://api.autohub.local',
    JWT_AUDIENCE: 'autohub-portal',
    COOKIE_SECURE: 'false',
    PASSWORD_PEPPER: key32(),
    TOKEN_HASH_KEY: key32(),
    FIELD_ENCRYPTION_KEY: key32(),
    AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
    MALWARE_SCAN_MODE: 'dev-bypass',
    MAIL_TRANSPORT: 'log',
    MAIL_FROM: 'no-reply@autohub.local',
  };
  writeFileSync('.env', Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  console.log('Wrote .env with freshly generated local secrets.');
}

async function enableRoles() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const urls = ['DATABASE_URL', 'AUTH_DATABASE_URL', 'MIGRATION_DATABASE_URL'].map((name) => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return new URL(value);
  });
  // Local Docker Postgres, or a Neon development branch. Azure (staging and
  // production) is never touched by this script.
  const isDevDatabase = (host) => ['127.0.0.1', 'localhost', '[::1]'].includes(host) || host.endsWith('.neon.tech');
  for (const url of urls) {
    if (!isDevDatabase(url.hostname)) {
      throw new Error('Refusing to change roles on a database that is not local or a Neon dev branch.');
    }
  }
  // Neon's pooled endpoint is the direct host with "-pooler" in its first label.
  const sameDatabase = (url) => `${url.hostname.replace('-pooler.', '.')}${url.pathname}`;
  if (new Set(urls.map(sameDatabase)).size !== 1) {
    throw new Error('DATABASE_URL, AUTH_DATABASE_URL and MIGRATION_DATABASE_URL must point at the same database.');
  }
  const [app, auth, owner] = urls;
  const client = new pg.Client({ connectionString: owner.toString() });
  await client.connect();
  try {
    for (const url of [app, auth]) {
      const role = decodeURIComponent(url.username);
      if (!['autohub_app', 'autohub_auth'].includes(role)) throw new Error(`Unexpected role in URL: ${role}`);
      await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${client.escapeLiteral(decodeURIComponent(url.password))}`);
    }
  } finally {
    await client.end();
  }
  console.log('autohub_app and autohub_auth can now log in (passwords from .env).');
}

/**
 * Neon development branch from ONE owner connection string.
 *
 * Put the URL Neon's console gives you in .env as NEON_DATABASE_URL (the
 * neondb_owner role; pooled or direct, either works), then run this. It:
 *   - sets MIGRATION_DATABASE_URL to the owner over the DIRECT host (Prisma Migrate needs it);
 *   - sets DATABASE_URL / AUTH_DATABASE_URL to the autohub_app / autohub_auth roles
 *     over the POOLED host, with generated passwords (kept on re-runs);
 *   - runs `prisma migrate deploy`, then lets both roles log in.
 * Other .env lines are left alone; the previous .env is saved as .env.backup.
 * Nothing secret is printed.
 */
async function setupNeon() {
  if (!existsSync('.env')) throw new Error('No .env yet: run `npm run setup:env` first, then add NEON_DATABASE_URL.');
  const original = readFileSync('.env', 'utf8');
  const current = parseEnv(original);

  const source = current.NEON_DATABASE_URL || current.MIGRATION_DATABASE_URL;
  if (!source) throw new Error('Set NEON_DATABASE_URL in .env to the owner connection string from the Neon console.');
  const ownerUrl = new URL(source);
  if (!ownerUrl.hostname.endsWith('.neon.tech')) throw new Error('NEON_DATABASE_URL must be a *.neon.tech host.');
  if (['autohub_app', 'autohub_auth'].includes(decodeURIComponent(ownerUrl.username))) {
    throw new Error('NEON_DATABASE_URL must use the owner role (e.g. neondb_owner), not an application role.');
  }
  const ownerPassword = decodeURIComponent(ownerUrl.password);
  if (!ownerPassword || ownerPassword.startsWith('<')) {
    throw new Error('NEON_DATABASE_URL still has no real password: replace <password> with the one from the Neon console.');
  }
  // Neon serves publicly trusted certificates, so always verify them. (node-postgres
  // already treats `require` as `verify-full` but warns about it on every connection.)
  ownerUrl.searchParams.set('sslmode', 'verify-full');

  const [endpoint, ...domain] = ownerUrl.hostname.split('.');
  const directHost = [endpoint.replace(/-pooler$/, ''), ...domain].join('.');
  const pooledHost = [`${endpoint.replace(/-pooler$/, '')}-pooler`, ...domain].join('.');

  const withRole = (base, host, user, pw) => {
    const url = new URL(base.toString());
    url.hostname = host;
    url.username = user;
    url.password = pw;
    return url.toString();
  };
  // Keep the passwords from an earlier run against the same branch, so re-running is harmless.
  const existingPassword = (name, role) => {
    try {
      const url = new URL(current[name] ?? '');
      return url.username === role && url.hostname === pooledHost ? decodeURIComponent(url.password) : null;
    } catch {
      return null;
    }
  };

  const updates = {
    MIGRATION_DATABASE_URL: withRole(ownerUrl, directHost, ownerUrl.username, decodeURIComponent(ownerUrl.password)),
    DATABASE_URL: withRole(ownerUrl, pooledHost, 'autohub_app', existingPassword('DATABASE_URL', 'autohub_app') ?? password()),
    AUTH_DATABASE_URL: withRole(ownerUrl, pooledHost, 'autohub_auth', existingPassword('AUTH_DATABASE_URL', 'autohub_auth') ?? password()),
  };

  copyFileSync('.env', '.env.backup');
  writeFileSync('.env', replaceEnv(original, updates, ['NEON_DATABASE_URL']), { mode: 0o600 });
  Object.assign(process.env, updates);
  console.log(`Wrote .env for Neon branch ${directHost} (previous file saved as .env.backup).`);

  console.log('Applying migrations…');
  const prismaPackage = createRequire(import.meta.url).resolve('prisma/package.json');
  const prismaCli = path.join(path.dirname(prismaPackage), JSON.parse(readFileSync(prismaPackage, 'utf8')).bin.prisma);
  const migrate = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], { stdio: 'inherit', env: process.env });
  if (migrate.status !== 0) throw new Error('prisma migrate deploy failed; .env is updated, fix the error and re-run.');

  await enableRoles();
  console.log('Neon is ready. Start the API with `npm run start:dev`.');
}

/** KEY=value lines only; comments and blanks are ignored. */
function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

/** Rewrites the given keys in place (appending missing ones) and drops `remove`; everything else is kept verbatim. */
function replaceEnv(text, updates, remove) {
  const pending = new Map(Object.entries(updates));
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (key && remove.includes(key)) continue;
    if (key && pending.has(key)) {
      lines.push(`${key}=${pending.get(key)}`);
      pending.delete(key);
    } else {
      lines.push(line);
    }
  }
  while (lines.length && lines.at(-1) === '') lines.pop();
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  return lines.join('\n') + '\n';
}

if (command === 'env') writeEnv();
else if (command === 'roles') await enableRoles();
else if (command === 'neon') await setupNeon();
else {
  console.error('Usage: node scripts/setup-local.mjs <env|roles|neon>');
  process.exit(1);
}
