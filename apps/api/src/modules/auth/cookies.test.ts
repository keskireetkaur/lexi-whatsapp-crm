import { describe, expect, it } from 'vitest';
import { clearSessionCookie, parseCookies, sessionCookie } from './cookies.js';

describe('cookies', () => {
  it('parses a cookie header', () => {
    expect(parseCookies('a=1; lexi_session=abc123; b=2')).toEqual({ a: '1', lexi_session: 'abc123', b: '2' });
  });

  it('handles a missing header', () => {
    expect(parseCookies(undefined)).toEqual({});
  });

  it('builds a safe session cookie', () => {
    const c = sessionCookie('tok', 100, true);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Secure');
    expect(clearSessionCookie(false)).toContain('Max-Age=0');
  });
});
