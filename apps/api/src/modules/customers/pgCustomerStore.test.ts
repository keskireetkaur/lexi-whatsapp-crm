import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgIngestStore } from '../ingest/pgIngestStore.js';
import { createPgCustomerStore } from './pgCustomerStore.js';

/** Real-database tests. Same rules as the other pg tests: TEST_DATABASE_URL, name must contain "test". */
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url) && new URL(url!).pathname.includes('test');

describe.skipIf(!enabled)('pg customer store (real database)', () => {
  let pool: pg.Pool;
  const store = () => createPgCustomerStore(pool);
  let userId: string;
  let customerId: string;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations, customer_requirements, requirement_history, stage_history, customers, business_numbers, users CASCADE');
    // Reset the lists to the seeded defaults.
    await pool.query("DELETE FROM stages WHERE name NOT IN ('New Lead','Outreach','Interested','Demo Requested','Demo Scheduled','Demo Completed','Negotiation / Onboarding','Active Customer','Inactive / Lost')");
    await pool.query('UPDATE stages SET is_active = true');
    await pool.query("DELETE FROM requirement_tags WHERE name NOT IN ('Legal Research','Contract Review','Document Analysis','Legal Drafting','Case Management','General Product Enquiry','Technical Assistance','Subscription / Pricing Enquiry','Other / Unclassified')");
    await pool.query('UPDATE requirement_tags SET is_active = true');
    await pool.query(`UPDATE stages SET position = CASE name WHEN 'New Lead' THEN 1 WHEN 'Outreach' THEN 2 WHEN 'Interested' THEN 3 WHEN 'Demo Requested' THEN 4 WHEN 'Demo Scheduled' THEN 5 WHEN 'Demo Completed' THEN 6 WHEN 'Negotiation / Onboarding' THEN 7 WHEN 'Active Customer' THEN 8 ELSE 9 END`);
    userId = (await pool.query("INSERT INTO users (email, name, role, password_hash) VALUES ('a@x.test','Agent A','agent','x') RETURNING id")).rows[0].id;
    await createPgIngestStore(pool).ingestMessage(
      { externalId: 'WA1', businessNumberId: '919800000001', direction: 'inbound', type: 'text', text: 'hello', contact: { phone: '+919876543210', name: 'Asha' }, timestamp: new Date(), source: 'live' },
      'baileys',
    );
    customerId = (await pool.query('SELECT id FROM customers')).rows[0].id;
  });

  const stageId = async (name: string) => (await pool.query('SELECT id FROM stages WHERE name = $1', [name])).rows[0].id as string;
  const tagId = async (name: string) => (await pool.query('SELECT id FROM requirement_tags WHERE name = $1', [name])).rows[0].id as string;

  it('shows the profile with stage, tags and conversations', async () => {
    const c = await store().get(customerId);
    expect(c).toMatchObject({ name: 'Asha', phone: '+919876543210', stageName: 'New Lead', priority: 'low', tags: [] });
    expect(c!.conversations).toHaveLength(1);
    expect(await store().get('not-a-uuid')).toBeNull();
  });

  it('edits only the fields given, and clears a field with null', async () => {
    await store().update(customerId, { organization: 'Rao & Co', notes: 'VIP' });
    await store().update(customerId, { notes: null });
    const c = await store().get(customerId);
    expect(c).toMatchObject({ name: 'Asha', organization: 'Rao & Co', notes: null });
    expect(await store().update('11111111-1111-1111-1111-111111111111', { name: 'x' })).toBe(false);
  });

  it('changes stage, records history with who and why, and ignores a repeat', async () => {
    const demo = await stageId('Demo Requested');
    expect(await store().setStage(customerId, demo, userId, 'Asked for a demo')).toBe('ok');
    expect(await store().setStage(customerId, demo, userId, null)).toBe('unchanged');
    expect((await store().get(customerId))!.stageName).toBe('Demo Requested');
    const h = await store().history(customerId);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ kind: 'stage', actorType: 'user', actorName: 'Agent A', detail: 'Asked for a demo', fromName: 'New Lead', toName: 'Demo Requested' });
  });

  it('refuses a stage that is switched off or unknown', async () => {
    const lost = await stageId('Inactive / Lost');
    await pool.query('UPDATE stages SET is_active = false WHERE id = $1', [lost]);
    expect(await store().setStage(customerId, lost, userId, null)).toBe('no_stage');
    expect(await store().setStage(customerId, '11111111-1111-1111-1111-111111111111', userId, null)).toBe('no_stage');
    expect(await store().setStage('11111111-1111-1111-1111-111111111111', await stageId('Outreach'), userId, null)).toBe('no_customer');
  });

  it('adds and removes tags with history, and handles repeats', async () => {
    const t = await tagId('Contract Review');
    expect(await store().addTag(customerId, t, userId)).toBe('ok');
    expect(await store().addTag(customerId, t, userId)).toBe('unchanged');
    expect((await store().get(customerId))!.tags.map((x) => x.name)).toEqual(['Contract Review']);
    expect(await store().removeTag(customerId, t, userId)).toBe('ok');
    expect(await store().removeTag(customerId, t, userId)).toBe('unchanged');
    const h = await store().history(customerId);
    expect(h.map((e) => [e.kind, e.detail, e.toName])).toEqual([['tag', 'removed', 'Contract Review'], ['tag', 'added', 'Contract Review']]);
  });

  it('will not add a switched-off tag', async () => {
    const t = await tagId('Other / Unclassified');
    await pool.query('UPDATE requirement_tags SET is_active = false WHERE id = $1', [t]);
    expect(await store().addTag(customerId, t, userId)).toBe('no_tag');
  });

  it('builds the pipeline with filters', async () => {
    await createPgIngestStore(pool).ingestMessage(
      { externalId: 'WA2', businessNumberId: '919800000002', direction: 'inbound', type: 'text', text: 'hi', contact: { phone: '+919811111111', name: 'Ravi' }, timestamp: new Date(), source: 'live' },
      'baileys',
    );
    await store().addTag(customerId, await tagId('Legal Research'), userId);
    const all = await store().pipeline({});
    expect(all).toHaveLength(2);
    expect(all.find((c) => c.name === 'Asha')).toMatchObject({ unreadCount: 1, tags: [{ name: 'Legal Research' }], numbers: expect.any(Array) });
    expect(all.find((c) => c.name === 'Asha')!.conversationId).toBeTruthy();
    expect((await store().pipeline({ tagId: await tagId('Legal Research') })).map((c) => c.name)).toEqual(['Asha']);
    expect((await store().pipeline({ q: 'rav' })).map((c) => c.name)).toEqual(['Ravi']);
    expect((await store().pipeline({ q: '98111' })).map((c) => c.name)).toEqual(['Ravi']);
    expect(await store().pipeline({ q: '%' })).toHaveLength(0); // a literal percent sign, not "match everything"
    const numberId = (await pool.query("SELECT id FROM business_numbers WHERE provider_phone_number_id = '919800000002'")).rows[0].id;
    expect((await store().pipeline({ numberId })).map((c) => c.name)).toEqual(['Ravi']);
  });

  it('manages stages: add, rename, order, and protects used or last stages', async () => {
    const made = await store().createStage('Proposal Sent');
    expect(made.result).toBe('ok');
    expect(made.stage!.position).toBe(10);
    expect((await store().createStage('proposal sent')).result).toBe('ok'); // names are case-sensitive; exact duplicates are refused:
    expect((await store().createStage('Proposal Sent')).result).toBe('name_taken');

    expect(await store().updateStage(made.stage!.id, { name: 'Proposal' })).toBe('ok');
    expect(await store().updateStage(made.stage!.id, { name: 'Outreach' })).toBe('name_taken');

    // A stage with customers cannot be switched off.
    expect(await store().updateStage(await stageId('New Lead'), { isActive: false })).toBe('in_use');
    expect(await store().updateStage(await stageId('Outreach'), { isActive: false })).toBe('ok');

    // Order: moving "Interested" up swaps it with the next visible neighbour.
    await store().moveStage(await stageId('Interested'), 'up');
    const order = (await store().listStages()).map((s) => s.name);
    expect(order.indexOf('Interested')).toBeLessThan(order.indexOf('Outreach'));
    const positions = (await store().listStages()).map((s) => s.position);
    expect(new Set(positions).size).toBe(positions.length);
    expect(await store().moveStage('11111111-1111-1111-1111-111111111111', 'up')).toBe('not_found');
  });

  it('never lets the last active stage be switched off', async () => {
    const stages = await store().listStages();
    const keep = stages.find((s) => s.name === 'New Lead')!;
    await pool.query('DELETE FROM customers');
    for (const s of stages) if (s.id !== keep.id) await store().updateStage(s.id, { isActive: false });
    expect(await store().updateStage(keep.id, { isActive: false })).toBe('last_active');
  });

  it('manages tags: add, rename, hide, duplicate', async () => {
    const made = await store().createTag('Immigration');
    expect(made.result).toBe('ok');
    expect((await store().createTag('Immigration')).result).toBe('name_taken');
    expect(await store().updateTag(made.tag!.id, { name: 'Immigration Law' })).toBe('ok');
    expect(await store().updateTag(made.tag!.id, { name: 'Legal Research' })).toBe('name_taken');
    expect(await store().updateTag(made.tag!.id, { isActive: false })).toBe('ok');
    expect(await store().updateTag('11111111-1111-1111-1111-111111111111', { isActive: false })).toBe('not_found');
    expect((await store().listTags()).find((t) => t.id === made.tag!.id)).toMatchObject({ name: 'Immigration Law', isActive: false });
  });
});
