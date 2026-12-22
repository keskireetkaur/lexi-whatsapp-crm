import { describe, expect, it } from 'vitest';
import { serviceWindow } from './window.js';

const now = new Date('2026-03-10T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);

describe('serviceWindow', () => {
  it('is open within 24 hours of the last customer message', () => {
    const w = serviceWindow(hoursAgo(23), now);
    expect(w.open).toBe(true);
    expect(w.expiresAt?.toISOString()).toBe('2026-03-10T13:00:00.000Z');
  });

  it('is closed at exactly 24 hours and after', () => {
    expect(serviceWindow(hoursAgo(24), now).open).toBe(false);
    expect(serviceWindow(hoursAgo(50), now).open).toBe(false);
  });

  it('is closed when the customer has never written', () => {
    expect(serviceWindow(null, now)).toEqual({ open: false, expiresAt: null });
  });
});
