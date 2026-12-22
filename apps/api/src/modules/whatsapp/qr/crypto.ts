import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** The key is 32 random bytes written as 64 hex characters (see `npm run gen-key`). */
export function parseEncryptionKey(hex: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('SESSION_ENCRYPTION_KEY must be exactly 64 hex characters');
  return Buffer.from(hex, 'hex');
}

/** AES-256-GCM. Output = 12-byte IV + 16-byte auth tag + ciphertext. */
export function encrypt(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Throws if the key is wrong or the data was changed. */
export function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < 28) throw new Error('Encrypted value is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
}
