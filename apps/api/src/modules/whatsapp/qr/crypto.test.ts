import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, parseEncryptionKey } from './crypto.js';

const key = randomBytes(32);

describe('session encryption', () => {
  it('round-trips data and does not store it as plain text', () => {
    const blob = encrypt(Buffer.from('secret login data'), key);
    expect(blob.toString('utf8')).not.toContain('secret');
    expect(decrypt(blob, key).toString()).toBe('secret login data');
  });
  it('uses a new IV each time', () => {
    expect(encrypt(Buffer.from('x'), key).equals(encrypt(Buffer.from('x'), key))).toBe(false);
  });
  it('rejects the wrong key and tampered data', () => {
    const blob = encrypt(Buffer.from('hello'), key);
    expect(() => decrypt(blob, randomBytes(32))).toThrow();
    blob[blob.length - 1]! ^= 1;
    expect(() => decrypt(blob, key)).toThrow();
  });
  it('accepts only a 64-character hex key', () => {
    expect(parseEncryptionKey('ab'.repeat(32))).toHaveLength(32);
    expect(() => parseEncryptionKey('short')).toThrow(/64 hex/);
    expect(() => parseEncryptionKey('zz'.repeat(32))).toThrow(/64 hex/);
  });
});
