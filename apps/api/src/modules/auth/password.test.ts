import { describe, expect, it } from 'vitest';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './password.js';

describe('passwords', () => {
  it('accepts the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('my-long-password');
    expect(await verifyPassword('my-long-password', hash)).toBe(true);
    expect(await verifyPassword('my-long-passwore', hash)).toBe(false);
  });

  it('gives a different hash each time (random salt)', async () => {
    expect(await hashPassword('same-password-1')).not.toBe(await hashPassword('same-password-1'));
  });

  it('rejects malformed stored hashes instead of crashing', async () => {
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('enforces the length policy', () => {
    expect(checkPasswordPolicy('short')).toMatch(/at least/);
    expect(checkPasswordPolicy('long-enough-password')).toBeNull();
  });
});
