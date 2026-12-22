import { describe, expect, it } from 'vitest';
import { safeEqualStrings, signBody, verifySignature } from './signature.js';

describe('webhook signatures', () => {
  const body = '{"hello":"world"}';

  it('accepts a correctly signed body', () => {
    expect(verifySignature('secret-1234', body, signBody('secret-1234', body))).toBe(true);
  });

  it('rejects the wrong secret, a changed body, and missing or junk headers', () => {
    const sig = signBody('secret-1234', body);
    expect(verifySignature('other-secret', body, sig)).toBe(false);
    expect(verifySignature('secret-1234', body + ' ', sig)).toBe(false);
    expect(verifySignature('secret-1234', body, undefined)).toBe(false);
    expect(verifySignature('secret-1234', body, 'sha256=abc')).toBe(false);
  });

  it('compares strings safely', () => {
    expect(safeEqualStrings('abc', 'abc')).toBe(true);
    expect(safeEqualStrings('abc', 'abd')).toBe(false);
    expect(safeEqualStrings('abc', 'abcd')).toBe(false);
  });
});
