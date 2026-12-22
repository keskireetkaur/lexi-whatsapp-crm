import { z } from 'zod';

/** Minutes a customer message may stay unanswered before each alert level is reached. */
export interface Thresholds {
  level1: number;
  level2: number;
  level3: number;
}
export type AlertLevel = 0 | 1 | 2 | 3;

/** 1 hour, 3 hours, 8 hours. An admin can change these. */
export const DEFAULT_THRESHOLDS: Thresholds = { level1: 60, level2: 180, level3: 480 };
export const LEVEL_NAMES: Record<1 | 2 | 3, string> = { 1: 'Reminder', 2: 'Urgent', 3: 'Critical' };

const minutes = z.number().int().min(1).max(10080); // 1 minute to 7 days
export const thresholdsSchema = z
  .object({ level1: minutes, level2: minutes, level3: minutes })
  .strict()
  .refine((t) => t.level1 < t.level2 && t.level2 < t.level3, { message: 'Each level must wait longer than the one before it (level 1 < level 2 < level 3)' });

/** Reads what is stored, falling back to the defaults if it is missing or damaged. */
export function parseThresholds(value: unknown): Thresholds {
  const parsed = thresholdsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_THRESHOLDS;
}

/** Which alert level a message that has waited this long has reached. 0 = not yet. */
export function levelFor(waitedMinutes: number, t: Thresholds): AlertLevel {
  if (waitedMinutes >= t.level3) return 3;
  if (waitedMinutes >= t.level2) return 2;
  if (waitedMinutes >= t.level1) return 1;
  return 0;
}
