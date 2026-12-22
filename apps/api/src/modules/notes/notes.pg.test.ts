import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness } from '../../testing/pgHarness.js';

describe.skipIf(!dbEnabled)('feature: internal comments, @mentions and notifications (real database)', () => {
  let pool: pg.Pool;
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: dbUrl, max: 5 });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    h = await makeHarness(pool);
  });
  const notifs = async (who: string) => (await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; title: string; body: string | null; link: string | null }[];

  it('tags a colleague, who gets an internal notification; the author and others do not', async () => {
    const { conversationId } = await h.firstContact();
    const res = await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'Kiran, can you confirm the delivery date?', mentionUserIds: [h.ids.kiran] });
    expect(res.statusCode).toBe(201);
    expect(res.json().note).toMatchObject({ authorName: 'Priya', mentions: [{ id: h.ids.kiran, name: 'Kiran', taggedByName: 'Priya', taggedById: h.ids.priya }] });
    const kiran = (await notifs('kiran')).filter((n) => n.type === 'mention');
    expect(kiran).toHaveLength(1);
    expect(kiran[0]).toMatchObject({ link: `conversation:${conversationId}` });
    expect(kiran[0]!.title).toContain('Priya tagged you');
    expect(await notifs('priya')).toHaveLength(0);
    expect(await notifs('manager')).toHaveLength(0);
  });

  it('keeps a record of who tagged whom, and in which conversation', async () => {
    const a = await h.firstContact();
    await h.call('priya', 'POST', `/conversations/${a.conversationId}/notes`, { body: 'need help', mentionUserIds: [h.ids.kiran, h.ids.manager] });
    const rows = (await pool.query(
      `SELECT au.name AS tagger, mu.name AS tagged, n.conversation_id FROM internal_note_mentions nm
       JOIN internal_notes n ON n.id = nm.note_id JOIN users au ON au.id = nm.tagged_by JOIN users mu ON mu.id = nm.user_id ORDER BY mu.name`,
    )).rows;
    expect(rows).toEqual([{ tagger: 'Priya', tagged: 'Kiran', conversation_id: a.conversationId }, { tagger: 'Priya', tagged: 'Manager', conversation_id: a.conversationId }]);
    expect((await pool.query("SELECT action FROM audit_log WHERE action = 'note.created' AND entity_id = $1", [a.conversationId])).rows).toHaveLength(1);
    expect((await h.call('manager', 'GET', `/conversations/${a.conversationId}/notes`)).json().notes).toHaveLength(1);
  });

  it('NEVER sends comments or tags to the customer: not a message, and no provider is called', async () => {
    const { conversationId } = await h.firstContact();
    const before = Number((await pool.query('SELECT count(*) FROM messages')).rows[0].count);
    await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'Internal only: customer is difficult', mentionUserIds: [h.ids.kiran, h.ids.manager] });
    expect(h.provider.texts).toHaveLength(0);
    expect(Number((await pool.query('SELECT count(*) FROM messages')).rows[0].count)).toBe(before);
    expect(JSON.stringify((await h.call('kiran', 'GET', `/conversations/${conversationId}`)).json().messages)).not.toContain('Internal only');
  });

  it('validates comments and the people tagged', async () => {
    const { conversationId } = await h.firstContact();
    const post = (payload: object) => h.call('priya', 'POST', `/conversations/${conversationId}/notes`, payload);
    expect((await post({ body: '   ' })).statusCode).toBe(400);
    expect((await post({ body: 'hi', mentionUserIds: ['00000000-0000-4000-8000-000000000000'] })).statusCode).toBe(422);
    expect((await h.call('priya', 'POST', '/conversations/00000000-0000-4000-8000-000000000000/notes', { body: 'hi' })).statusCode).toBe(404);
    await pool.query("UPDATE users SET is_active = false WHERE email = 'kiran@wf.test'");
    expect((await post({ body: 'hi', mentionUserIds: [h.ids.kiran] })).statusCode).toBe(422);
  });

  it('lists the team so any employee can pick someone to tag', async () => {
    const team = (await h.call('priya', 'GET', '/team')).json().team as { name: string }[];
    expect(team.map((t) => t.name)).toEqual(expect.arrayContaining(['Admin', 'Kiran', 'Manager', 'Priya']));
  });

  it('only the author or an admin can delete a comment', async () => {
    const { conversationId } = await h.firstContact();
    const note = (await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'oops' })).json().note;
    expect((await h.call('kiran', 'DELETE', `/notes/${note.id}`)).statusCode).toBe(403);
    expect((await h.call('priya', 'DELETE', `/notes/${note.id}`)).statusCode).toBe(204);
    const again = (await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'oops 2' })).json().note;
    expect((await h.call('admin', 'DELETE', `/notes/${again.id}`)).statusCode).toBe(204);
  });

  it('assigning a client notifies the assignee; notifications are private and can be marked read', async () => {
    const { customerId, conversationId } = await h.firstContact();
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    expect((await notifs('kiran')).some((n) => n.type === 'assignment')).toBe(true);
    await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'one', mentionUserIds: [h.ids.kiran] });
    const list = (await h.call('kiran', 'GET', '/notifications')).json();
    expect(list.unread).toBe(2);
    const first = (await pool.query('SELECT id FROM notifications WHERE user_id = $1 ORDER BY created_at LIMIT 1', [h.ids.kiran])).rows[0].id;
    expect((await h.call('priya', 'POST', `/notifications/${first}/read`)).statusCode).toBe(404); // not hers
    expect((await h.call('kiran', 'POST', `/notifications/${first}/read`)).statusCode).toBe(204);
    expect((await h.call('kiran', 'POST', '/notifications/read-all')).json().marked).toBe(1);
    expect((await h.call('kiran', 'GET', '/notifications')).json().unread).toBe(0);
    expect((await h.app.inject({ method: 'GET', url: '/notifications' })).statusCode).toBe(401);
  });
});
