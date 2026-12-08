import { describe, expect, it } from 'vitest';
import { unitConfig } from '../../../test/support/unit-env.js';
import { FieldEncryption } from './field-encryption.service.js';

describe('FieldEncryption', () => {
  const encryption = new FieldEncryption(unitConfig());

  it('round-trips a value bound to its row', () => {
    const payload = encryption.encrypt('JBSWY3DPEHPK3PXP', 'user-1');
    expect(payload).toMatch(/^v1\./);
    expect(payload).not.toContain('JBSWY3DPEHPK3PXP');
    expect(encryption.decrypt(payload, 'user-1')).toBe('JBSWY3DPEHPK3PXP');
  });

  it('uses a fresh IV every time', () => {
    expect(encryption.encrypt('same', 'user-1')).not.toBe(encryption.encrypt('same', 'user-1'));
  });

  it('refuses a ciphertext copied onto another row', () => {
    const payload = encryption.encrypt('secret', 'user-1');
    expect(() => encryption.decrypt(payload, 'user-2')).toThrow();
  });

  it('detects tampering', () => {
    const [version, iv, tag, ciphertext] = encryption.encrypt('secret', 'user-1').split('.');
    const flipped = Buffer.from(ciphertext!, 'base64url');
    flipped[0] = flipped[0]! ^ 0x01;
    expect(() => encryption.decrypt([version, iv, tag, flipped.toString('base64url')].join('.'), 'user-1')).toThrow();
  });

  it('refuses a payload encrypted with another key', () => {
    const other = new FieldEncryption(unitConfig());
    expect(() => encryption.decrypt(other.encrypt('secret', 'user-1'), 'user-1')).toThrow();
  });

  it('rejects unknown payload formats', () => {
    expect(() => encryption.decrypt('v0.a.b.c', 'user-1')).toThrow(/Unsupported/);
  });
});
