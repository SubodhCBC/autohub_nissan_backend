#!/usr/bin/env node
/**
 * Prints freshly generated secrets for a LOCAL `.env`.
 *
 *   npm run secrets:generate
 *
 * Output goes to stdout only — nothing is written to disk. Paste the lines
 * into your git-ignored `.env`. In Azure, generate these once per environment
 * and store them in that environment's Key Vault; never reuse local values.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const base64 = (value) => Buffer.from(value).toString('base64');
const key32 = () => randomBytes(32).toString('base64');

process.stdout.write(
  [
    `JWT_PRIVATE_KEY=${base64(privateKey)}`,
    `JWT_PUBLIC_KEY=${base64(publicKey)}`,
    `PASSWORD_PEPPER=${key32()}`,
    `TOKEN_HASH_KEY=${key32()}`,
    `FIELD_ENCRYPTION_KEY=${key32()}`,
    `SCAN_WEBHOOK_SECRET=${key32()}`,
    '',
  ].join('\n'),
);
