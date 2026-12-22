import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from '../../testing/pgHarness.js';

describe.skipIf(!dbEnabled)('feature: flagging individual messages (real database)', () => {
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
  const firstMessageId = async (conversationId: string) => (await pool.query('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY sent_at LIMIT 1', [conversationId])).rows[0].id as string;

  it('flags one specific incoming message and tags a colleague, leaving the other messages untouched', async () => {
    const { conversationId } = await h.firstContact({ text: 'first', timestamp: minsAgo(3) });
    await h.ingest.ingestMessage(h.msg({ text: 'Can you give a 20% discount?', timestamp: minsAgo(2) }), 'mock');
    await h.ingest.ingestMessage(h.msg({ text: 'thanks', timestamp: minsAgo(1) }), 'mock');
    const thread = (await h.call('kiran', 'GET', `/conversations/${conversationId}`)).json().messages as { id: string; body: string }[];
    const target = thread.find((m) => m.body?.includes('discount'))!;

    const res = await h.call('kiran', 'POST', `/messages/${target.id}/flags`, { flag: 'input_needed', note: 'Needs manager approval', mentionUserIds: [h.ids.manager] });
    expect(res.statusCode).toBe(201);
    expect(res.json().note).toMatchObject({ messageId: target.id, flag: 'input_needed', body: 'Needs manager approval', authorName: 'Kiran', mentions: [{ name: 'Manager', taggedByName: 'Kiran' }] });

    const notes = (await h.call('priya', 'GET', `/conversations/${conversationId}/notes`)).json().notes as { messageId: string }[];
    expect(notes.map((n) => n.messageId)).toEqual([target.id]); // attached to that message only
    const told = (await h.call('manager', 'GET', '/notifications')).json().notifications[0];
    expect(told.title).toContain('needs input');
    expect(told.body).toContain('20% discount');
    expect(h.provider.texts).toHaveLength(0); // internal: nothing went to WhatsApp
    expect(JSON.stringify((await h.call('kiran', 'GET', `/conversations/${conversationId}`)).json().messages)).not.toContain('Needs manager approval');
  });

  it('works on messages of any chat (including personal/direct ones) with every flag type, and rejects bad input', async () => {
    const { conversationId } = await h.firstContact({ businessNumberId: '919000000009' });
    const id = await firstMessageId(conversationId);
    for (const flag of ['attention', 'clarification', 'follow_up', 'input_needed']) {
      expect((await h.call('kiran', 'POST', `/messages/${id}/flags`, { flag })).statusCode).toBe(201);
    }
    expect((await h.call('kiran', 'POST', `/messages/${id}/flags`, { flag: 'urgent!!' })).statusCode).toBe(400);
    expect((await h.call('kiran', 'POST', '/messages/00000000-0000-4000-8000-000000000000/flags', { flag: 'attention' })).statusCode).toBe(404);
    expect((await h.call('kiran', 'POST', `/messages/${id}/flags`, { flag: 'attention', mentionUserIds: ['00000000-0000-4000-8000-000000000000'] })).statusCode).toBe(422);
    expect((await h.call('kiran', 'GET', `/conversations/${conversationId}/notes`)).json().notes).toHaveLength(4);
  });

  it('tells the assigned employee when a colleague flags a message, but not about their own flags', async () => {
    const { customerId, conversationId } = await h.firstContact();
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    const id = await firstMessageId(conversationId);
    const flagged = async () => (await h.call('kiran', 'GET', '/notifications')).json().notifications.filter((n: { type: string }) => n.type === 'flag').length;
    await h.call('priya', 'POST', `/messages/${id}/flags`, { flag: 'attention' });
    expect(await flagged()).toBe(1);
    await h.call('kiran', 'POST', `/messages/${id}/flags`, { flag: 'follow_up' });
    expect(await flagged()).toBe(1);
  });

  it('a flag can be marked resolved and reopened', async () => {
    const { conversationId } = await h.firstContact();
    const note = (await h.call('kiran', 'POST', `/messages/${await firstMessageId(conversationId)}/flags`, { flag: 'clarification' })).json().note;
    const done = (await h.call('priya', 'POST', `/notes/${note.id}/resolve`, { resolved: true })).json().note;
    expect([done.resolvedByName, done.resolvedAt !== null]).toEqual(['Priya', true]);
    expect((await h.call('priya', 'POST', `/notes/${note.id}/resolve`, { resolved: false })).json().note.resolvedAt).toBeNull();
    expect((await h.call('priya', 'POST', '/notes/00000000-0000-4000-8000-000000000000/resolve', { resolved: true })).statusCode).toBe(404);
  });

  it('flags go with their message if the chat is deleted', async () => {
    const { conversationId } = await h.firstContact();
    await h.call('kiran', 'POST', `/messages/${await firstMessageId(conversationId)}/flags`, { flag: 'attention' });
    await pool.query('DELETE FROM conversations WHERE id = $1', [conversationId]);
    expect(Number((await pool.query('SELECT count(*) FROM internal_notes WHERE message_id IS NOT NULL')).rows[0].count)).toBe(0);
  });
});
