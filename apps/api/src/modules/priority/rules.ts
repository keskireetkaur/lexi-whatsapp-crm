import { z } from 'zod';

/** Stored values on customers.priority. P1 = critical ... P4 = low. */
export type Level = 'critical' | 'high' | 'medium' | 'low';
export const LEVELS: Level[] = ['critical', 'high', 'medium', 'low'];
export const LABEL: Record<Level, string> = { critical: 'P1', high: 'P2', medium: 'P3', low: 'P4' };
export const LABEL_TO_LEVEL: Record<string, Level> = { P1: 'critical', P2: 'high', P3: 'medium', P4: 'low' };

const pts = z.number().int().min(0).max(100);
const mins = z.number().int().min(1).max(10080);
const weights = z.record(z.string().min(1).max(100), pts);

export const rulesSchema = z
  .object({
    /** Points by stage name. A stage that is not listed adds nothing. */
    stageWeights: weights,
    /** Points by requirement tag name. */
    tagWeights: weights,
    /** The longer the customer's oldest unanswered message has waited, the more points (three steps). */
    waitTiers: z.tuple([z.object({ afterMinutes: mins, points: pts }), z.object({ afterMinutes: mins, points: pts }), z.object({ afterMinutes: mins, points: pts })]),
    followUp: z.object({ pending: pts, overdue: pts }).strict(),
    /** Score needed for P1, P2 and P3. Below the last one is P4. */
    cutoffs: z.object({ p1: pts, p2: pts, p3: pts }).strict(),
    /** A customer who has waited this long is raised to at least P2 / P1, whatever the score says. */
    escalation: z.object({ p2AfterMinutes: mins, p1AfterMinutes: mins }).strict(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const [a, b, c] = r.waitTiers;
    if (!(a.afterMinutes < b.afterMinutes && b.afterMinutes < c.afterMinutes)) ctx.addIssue({ code: 'custom', message: 'Each waiting step must be longer than the one before it' });
    if (!(r.cutoffs.p1 > r.cutoffs.p2 && r.cutoffs.p2 > r.cutoffs.p3)) ctx.addIssue({ code: 'custom', message: 'The score needed must go down from P1 to P2 to P3' });
    if (!(r.escalation.p2AfterMinutes < r.escalation.p1AfterMinutes)) ctx.addIssue({ code: 'custom', message: 'Escalation to P1 must come after escalation to P2' });
  });
export type Rules = z.infer<typeof rulesSchema>;

export const DEFAULT_RULES: Rules = {
  stageWeights: { 'New Lead': 15, Outreach: 5, Interested: 20, 'Demo Requested': 30, 'Demo Scheduled': 25, 'Demo Completed': 20, 'Negotiation / Onboarding': 30, 'Active Customer': 15, 'Inactive / Lost': 0 },
  tagWeights: { 'Subscription / Pricing Enquiry': 15, 'Technical Assistance': 15, 'General Product Enquiry': 5, 'Legal Research': 5, 'Contract Review': 5, 'Document Analysis': 5, 'Legal Drafting': 5, 'Case Management': 5 },
  waitTiers: [{ afterMinutes: 60, points: 15 }, { afterMinutes: 180, points: 30 }, { afterMinutes: 480, points: 50 }],
  followUp: { pending: 5, overdue: 30 },
  cutoffs: { p1: 70, p2: 45, p3: 20 },
  escalation: { p2AfterMinutes: 180, p1AfterMinutes: 480 },
};

export function parseRules(value: unknown): Rules {
  const parsed = rulesSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_RULES;
}

export interface CustomerSignals {
  stageName: string;
  tags: string[];
  /** When the customer's oldest unanswered message arrived, over all their open chats. */
  awaitingSince: Date | null;
  pendingFollowUps: number;
  overdueFollowUps: number;
  override: { level: Level; reason: string; byName: string | null; until: Date | null } | null;
}

export interface Computed {
  score: number;
  /** What the rules alone say. */
  ruleLevel: Level;
  /** What is shown: the manager's override while it lasts, otherwise ruleLevel. */
  level: Level;
  reason: string;
  overrideExpired: boolean;
}

const levelFromScore = (score: number, c: Rules['cutoffs']): Level => (score >= c.p1 ? 'critical' : score >= c.p2 ? 'high' : score >= c.p3 ? 'medium' : 'low');
const rank = (l: Level) => LEVELS.indexOf(l); // lower = more urgent
const dur = (m: number) => (m % 60 === 0 && m >= 60 ? `${m / 60}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);

/** Pure and deterministic: the same inputs always give the same score and the same plain-words reason. */
export function computePriority(s: CustomerSignals, rules: Rules, now: Date): Computed {
  const parts: string[] = [];
  let score = 0;
  const add = (points: number, text: string) => { if (points > 0) { score += points; parts.push(`${text} (+${points})`); } };

  add(rules.stageWeights[s.stageName] ?? 0, `Stage: ${s.stageName}`);
  for (const t of s.tags) add(rules.tagWeights[t] ?? 0, `Needs: ${t}`);
  const waited = s.awaitingSince ? Math.max(0, Math.floor((now.getTime() - s.awaitingSince.getTime()) / 60000)) : 0;
  let tier = null as null | (typeof rules.waitTiers)[number];
  for (const t of rules.waitTiers) if (s.awaitingSince && waited >= t.afterMinutes) tier = t;
  if (tier) add(tier.points, `Waiting over ${dur(tier.afterMinutes)} for a reply`);
  if (s.overdueFollowUps > 0) add(rules.followUp.overdue, s.overdueFollowUps === 1 ? 'Follow-up overdue' : `${s.overdueFollowUps} follow-ups overdue`);
  else if (s.pendingFollowUps > 0) add(rules.followUp.pending, 'Follow-up pending');

  let ruleLevel = levelFromScore(score, rules.cutoffs);
  if (s.awaitingSince) {
    if (waited >= rules.escalation.p1AfterMinutes && rank(ruleLevel) > rank('critical')) { ruleLevel = 'critical'; parts.push(`Escalated to P1: no reply for over ${dur(rules.escalation.p1AfterMinutes)}`); }
    else if (waited >= rules.escalation.p2AfterMinutes && rank(ruleLevel) > rank('high')) { ruleLevel = 'high'; parts.push(`Escalated to P2: no reply for over ${dur(rules.escalation.p2AfterMinutes)}`); }
  }
  const base = parts.length ? parts.join(' · ') : 'Nothing is waiting and nothing is due';

  const active = s.override && (!s.override.until || s.override.until > now) ? s.override : null;
  const overrideExpired = Boolean(s.override && !active);
  if (active) {
    const until = active.until ? ` until ${active.until.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })}` : '';
    const reason = `Set to ${LABEL[active.level]} by ${active.byName ?? 'a manager'}${until}: ${active.reason}. The rules alone say ${LABEL[ruleLevel]}: ${base}`;
    return { score, ruleLevel, level: active.level, reason, overrideExpired };
  }
  return { score, ruleLevel, level: ruleLevel, reason: `${LABEL[ruleLevel]}: ${base}`, overrideExpired };
}
