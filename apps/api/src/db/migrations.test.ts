import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MIGRATION_NAME, listMigrationFiles } from './migrations.js';

const dir = fileURLToPath(new URL('../../migrations/', import.meta.url));

describe('migration files', () => {
  it('have valid, sequential names', async () => {
    const files = await listMigrationFiles(dir);
    expect(files.length).toBeGreaterThan(0);
    files.forEach((file, i) => {
      expect(file).toMatch(MIGRATION_NAME);
      expect(Number(file.slice(0, 3))).toBe(i + 1);
    });
  });

  it('create every core table', () => {
    const sql = readFileSync(path.join(dir, '001_init.sql'), 'utf8');
    const tables = [
      'users', 'business_numbers', 'stages', 'requirement_tags', 'app_settings',
      'customers', 'customer_requirements', 'conversations', 'messages', 'internal_notes',
      'webhook_events', 'assignment_history', 'stage_history', 'priority_history',
      'requirement_history', 'follow_ups', 'ai_recommendations', 'notifications', 'audit_log',
    ];
    for (const t of tables) {
      expect(sql, `missing table ${t}`).toMatch(new RegExp(`CREATE TABLE ${t} \\(`));
    }
  });
});
