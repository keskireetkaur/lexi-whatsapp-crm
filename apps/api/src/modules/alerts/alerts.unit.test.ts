import { describe, expect, it } from 'vitest';
import type { UserRecord } from '../auth/store.js';
import { alertRecipients, formatWait } from './service.js';
import { DEFAULT_THRESHOLDS, levelFor, parseThresholds, thresholdsSchema } from './thresholds.js';

const u = (id: string, role: UserRecord['role'], isActive = true) => ({ id, role, isActive }) as UserRecord;
const team = [u('owner', 'agent'), u('other', 'agent'), u('mgr', 'manager'), u('adm', 'admin'), u('gone', 'manager', false)];

describe('alert thresholds', () => {
  it('defaults to 1 hour, 3 hours, 8 hours; first alert is at 1 hour', () => {
    expect(DEFAULT_THRESHOLDS).toEqual({ level1: 60, level2: 180, level3: 480 });
    expect([0, 59, 60, 179, 180, 479, 480, 5000].map((m) => levelFor(m, DEFAULT_THRESHOLDS))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
  });
  it('honours configured thresholds', () => {
    expect(levelFor(10, { level1: 5, level2: 10, level3: 20 })).toBe(2);
  });
  it('accepts only whole minutes that strictly increase', () => {
    expect(thresholdsSchema.safeParse({ level1: 30, level2: 90, level3: 240 }).success).toBe(true);
    for (const bad of [{ level1: 60, level2: 60, level3: 90 }, { level1: 90, level2: 60, level3: 120 }, { level1: 0, level2: 5, level3: 9 }, { level1: 1.5, level2: 5, level3: 9 }, { level1: 1, level2: 2, level3: 99999 }, { level1: 1, level2: 2 }, { level1: 1, level2: 2, level3: 3, x: 1 }]) {
      expect(thresholdsSchema.safeParse(bad).success).toBe(false);
    }
  });
  it('falls back to defaults when the stored value is damaged', () => {
    expect(parseThresholds({ nonsense: true })).toEqual(DEFAULT_THRESHOLDS);
    expect(parseThresholds(undefined)).toEqual(DEFAULT_THRESHOLDS);
  });
});

describe('alert recipients escalate with the level', () => {
  it('level 1 goes to the assigned employee only; 2 adds managers; 3 adds admins', () => {
    expect(alertRecipients(1, 'owner', team)).toEqual(['owner']);
    expect(alertRecipients(2, 'owner', team).sort()).toEqual(['mgr', 'owner']);
    expect(alertRecipients(3, 'owner', team).sort()).toEqual(['adm', 'mgr', 'owner']);
  });
  it('an unassigned or deactivated owner means managers and admins are told straight away', () => {
    expect(alertRecipients(1, null, team).sort()).toEqual(['adm', 'mgr']);
    expect(alertRecipients(1, 'gone', team).sort()).toEqual(['adm', 'mgr']);
  });
  it('formats waits', () => {
    expect([formatWait(45), formatWait(60), formatWait(135)]).toEqual(['45m', '1h 0m', '2h 15m']);
  });
});
