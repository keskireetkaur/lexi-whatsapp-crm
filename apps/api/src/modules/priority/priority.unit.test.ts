import { describe, expect, it } from 'vitest';
import { computePriority, DEFAULT_RULES, rulesSchema, type CustomerSignals } from './rules.js';

const now = new Date('2026-12-22T10:00:00Z');
const ago = (m: number) => new Date(now.getTime() - m * 60_000);
const base: CustomerSignals = { stageName: 'Interested', tags: [], awaitingSince: null, pendingFollowUps: 0, overdueFollowUps: 0, override: null };
const run = (s: Partial<CustomerSignals>, rules = DEFAULT_RULES) => computePriority({ ...base, ...s }, rules, now);

describe('priority rules (FR-09)', () => {
  it('scores from stage weight, tags, waiting time and follow-ups, and explains each part', () => {
    const r = run({ stageName: 'Negotiation / Onboarding', tags: ['Technical Assistance'], awaitingSince: ago(200), overdueFollowUps: 1 });
    expect(r.score).toBe(30 + 15 + 30 + 30);
    expect(r.level).toBe('critical');
    expect(r.reason).toBe('P1: Stage: Negotiation / Onboarding (+30) · Needs: Technical Assistance (+15) · Waiting over 3h for a reply (+30) · Follow-up overdue (+30)');
  });
  it('a quiet customer is P4 and says why', () => {
    const r = run({ stageName: 'Outreach' });
    expect([r.level, r.score]).toEqual(['low', 5]);
    expect(run({ stageName: 'Inactive / Lost' }).reason).toBe('P4: Nothing is waiting and nothing is due');
  });
  it('waiting steps rise with time and nothing is added before the first step', () => {
    const s = (m: number) => run({ stageName: 'Inactive / Lost', awaitingSince: ago(m) }).score;
    expect([s(59), s(60), s(179), s(180), s(479), s(480)]).toEqual([0, 15, 15, 30, 30, 50]);
  });
  it('follow-ups: pending adds a little, due or overdue adds a lot, and they do not stack', () => {
    const f = (pending: number, overdue: number) => run({ stageName: 'Inactive / Lost', pendingFollowUps: pending, overdueFollowUps: overdue }).score;
    expect([f(0, 0), f(2, 0), f(0, 1), f(3, 2)]).toEqual([0, 5, 30, 30]);
  });
  it('cutoffs decide P1-P4', () => {
    const lvl = (score: number) => run({ stageName: 'Inactive / Lost' }, { ...DEFAULT_RULES, stageWeights: { 'Inactive / Lost': score } }).level;
    expect([lvl(19), lvl(20), lvl(44), lvl(45), lvl(69), lvl(70)]).toEqual(['low', 'medium', 'medium', 'high', 'high', 'critical']);
  });
  it('waiting too long escalates automatically, whatever the score', () => {
    const lost = { stageName: 'Inactive / Lost' };
    expect(run({ ...lost, awaitingSince: ago(179) }).level).toBe('low');
    const p2 = run({ ...lost, awaitingSince: ago(181) });
    expect(p2.level).toBe('high');
    expect(p2.reason).toContain('Escalated to P2: no reply for over 3h');
    const p1 = run({ ...lost, awaitingSince: ago(500) });
    expect(p1.level).toBe('critical');
    expect(p1.reason).toContain('Escalated to P1: no reply for over 8h');
    expect(run({ ...lost }).level).toBe('low'); // not waiting: no escalation
  });
  it('a manager override wins while active, and the reason shows both views', () => {
    const o = { level: 'critical' as const, reason: 'Big account', byName: 'Meera', until: null };
    const r = run({ stageName: 'Outreach', override: o });
    expect([r.level, r.ruleLevel, r.overrideExpired]).toEqual(['critical', 'low', false]);
    expect(r.reason).toBe('Set to P1 by Meera: Big account. The rules alone say P4: Stage: Outreach (+5)');
    expect(run({ override: { ...o, until: new Date(now.getTime() + 3_600_000) } }).level).toBe('critical');
  });
  it('an expired override is ignored and flagged for clearing', () => {
    const r = run({ stageName: 'Outreach', override: { level: 'critical', reason: 'x', byName: 'M', until: ago(1) } });
    expect([r.level, r.overrideExpired]).toEqual(['low', true]);
  });
  it('is configurable, with validation', () => {
    const custom = { ...DEFAULT_RULES, stageWeights: { Outreach: 90 } };
    expect(run({ stageName: 'Outreach' }, custom).level).toBe('critical');
    expect(rulesSchema.safeParse(DEFAULT_RULES).success).toBe(true);
    const bad = (patch: object) => rulesSchema.safeParse({ ...DEFAULT_RULES, ...patch }).success;
    expect(bad({ cutoffs: { p1: 40, p2: 45, p3: 20 } })).toBe(false);
    expect(bad({ escalation: { p2AfterMinutes: 500, p1AfterMinutes: 480 } })).toBe(false);
    expect(bad({ waitTiers: [{ afterMinutes: 60, points: 1 }, { afterMinutes: 60, points: 2 }, { afterMinutes: 70, points: 3 }] })).toBe(false);
    expect(bad({ stageWeights: { A: 1.5 } })).toBe(false);
    expect(bad({ stageWeights: { A: 101 } })).toBe(false);
    expect(bad({ surprise: 1 })).toBe(false);
  });
});
