#!/usr/bin/env node
/**
 * Local and CI database setup. Never prints a secret.
 *
 *   node scripts/setup-local.mjs env     # writes a fresh .env with random secrets (refuses to overwrite)
 *   node scripts/setup-local.mjs neon    # points .env at a Neon dev branch from ONE URL and applies migrations
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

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
  const dbPassword = password();
  const lines = {
    NODE_ENV: 'development',
    PORT: '4000',
    LOG_LEVEL: 'warn',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    TRUST_PROXY_HOPS: '0',
    API_DOCS_ENABLED: 'true',
    LOCAL_POSTGRES_PASSWORD: dbPassword,
    DATABASE_URL: `postgresql://autohub_owner:${dbPassword}@127.0.0.1:15432/autohub`,
    JWT_PRIVATE_KEY: base64(privateKey),
    JWT_PUBLIC_KEY: base64(publicKey),
    COOKIE_SECURE: 'false',
    PASSWORD_PEPPER: key32(),
    TOKEN_HASH_KEY: key32(),
    FIELD_ENCRYPTION_KEY: key32(),
    AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
    UPLOAD_MAX_BYTES: String(15 * 1024 * 1024),
    MALWARE_SCAN_MODE: 'dev-bypass',
    MAIL_TRANSPORT: 'log',
    MAIL_FROM: 'no-reply@autohub.local',
  };
  writeFileSync('.env', Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  console.log('Wrote .env with freshly generated local secrets.');
}

async function setupNeon() {
  if (!existsSync('.env')) throw new Error('No .env yet: run `npm run setup:env` first, then add NEON_DATABASE_URL or DATABASE_URL.');
  const original = readFileSync('.env', 'utf8');
  const current = parseEnv(original);

  const source = current.NEON_DATABASE_URL || current.DATABASE_URL;
  if (!source) throw new Error('Set DATABASE_URL (or NEON_DATABASE_URL) in .env to the Neon connection string.');
  const url = new URL(source);
  if (!url.hostname.endsWith('.neon.tech')) throw new Error('DATABASE_URL must be a *.neon.tech host.');
  const dbPassword = decodeURIComponent(url.password);
  if (!dbPassword || dbPassword.startsWith('<')) {
    throw new Error('DATABASE_URL still has no real password: replace <password> with the one from the Neon console.');
  }

  url.searchParams.set('sslmode', 'verify-full');
  const [endpoint, ...domain] = url.hostname.split('.');
  // Use the direct (non-pooled) host so Prisma migrations and app queries share one DATABASE_URL cleanly.
  url.hostname = [endpoint.replace(/-pooler$/, ''), ...domain].join('.');

  const updates = { DATABASE_URL: url.toString() };
  copyFileSync('.env', '.env.backup');
  writeFileSync('.env', replaceEnv(original, updates, ['NEON_DATABASE_URL']), { mode: 0o600 });
  Object.assign(process.env, updates);
  console.log(`Wrote single DATABASE_URL for Neon branch ${url.hostname} (previous file saved as .env.backup).`);

  console.log('Applying migrations…');
  const prismaPackage = createRequire(import.meta.url).resolve('prisma/package.json');
  const prismaCli = path.join(path.dirname(prismaPackage), JSON.parse(readFileSync(prismaPackage, 'utf8')).bin.prisma);
  const migrate = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], { stdio: 'inherit', env: process.env });
  if (migrate.status !== 0) throw new Error('prisma migrate deploy failed; .env is updated, fix the error and re-run.');

  console.log('Neon is ready. Start the API with `npm run start:dev`.');
}

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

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
else if (command === 'neon') await setupNeon();
else {
  console.error('Usage: node scripts/setup-local.mjs <env|neon>');
  process.exit(1);
}
