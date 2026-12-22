import { describe, expect, it } from 'vitest';
import { LoginLimiter } from './loginLimiter.js';

describe('LoginLimiter', () => {
  it('blocks after too many failures and clears after the window', () => {
    let now = 0;
    const limiter = new LoginLimiter(3, 1000, () => now);
    for (let i = 0; i < 3; i++) limiter.recordFailure('k');
    expect(limiter.isBlocked('k')).toBe(true);
    now = 1500;
    expect(limiter.isBlocked('k')).toBe(false);
  });

  it('reset clears failures', () => {
    const limiter = new LoginLimiter(2, 1000, () => 0);
    limiter.recordFailure('k');
    limiter.recordFailure('k');
    limiter.reset('k');
    expect(limiter.isBlocked('k')).toBe(false);
  });
});
