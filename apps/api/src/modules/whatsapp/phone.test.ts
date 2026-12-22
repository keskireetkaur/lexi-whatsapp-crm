import { describe, expect, it } from 'vitest';
import { normalizePhone } from './phone.js';

describe('normalizePhone', () => {
  it('adds a + to WhatsApp style digits', () => {
    expect(normalizePhone('919876543210')).toBe('+919876543210');
  });

  it('gives the same answer however the number is written', () => {
    const forms = ['+91 98765 43210', '91-98765-43210', '(91) 9876543210', '0091 9876543210', '+919876543210'];
    for (const f of forms) expect(normalizePhone(f)).toBe('+919876543210');
  });

  it('rejects things that cannot be an international number', () => {
    expect(normalizePhone('')).toBeUndefined();
    expect(normalizePhone('12345')).toBeUndefined();
    expect(normalizePhone('09876543210')).toBeUndefined(); // starts with 0: no country code
    expect(normalizePhone('1'.repeat(16))).toBeUndefined();
    expect(normalizePhone(undefined)).toBeUndefined();
    expect(normalizePhone({})).toBeUndefined();
  });
});
