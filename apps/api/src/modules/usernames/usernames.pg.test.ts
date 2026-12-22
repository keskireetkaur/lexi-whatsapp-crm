import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness } from '../../testing/pgHarness.js';
import { extractHandles } from './store.js';

describe('extractHandles', () => {
  it('finds @handles, ignores emails, strips trailing punctuation, lower-cases and de-duplicates', () => {
    expect(extractHandles('ask @Kiran. and @priya-s, not a@b.com or me@x')).toEqual(['kiran', 'priya-s']);
    expect(extractHandles('@kiran @KIRAN')).toEqual(['kiran']);
    expect(extractHandles('no tags here')).toEqual([]);
  });
});

describe.skipIf(!dbEnabled)('feature: usernames and @tagging in internal notes (real database)', () => {
  let pool: pg.Pool;
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeAll(() => { pool = new pg.Pool({ connectionString: dbUrl, max: 5 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => { h = await makeHarness(pool); });
  const setName = (who: string, username: string) => h.call(who, 'PUT', '/me/username', { username });
  const notifs = async (who: string) => (await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; title: string }[];

  it('starts empty, saves a lower-cased username, and rejects bad or taken ones', async () => {
    expect((await h.call('kiran', 'GET', '/me/username')).json()).toEqual({ username: null });
    expect((await setName('kiran', '  Kiran.S ')).json()).toEqual({ username: 'kiran.s' });
    expect((await h.call('kiran', 'GET', '/me/username')).json()).toEqual({ username: 'kiran.s' });
    expect((await setName('kiran', 'ab')).statusCode).toBe(400);
    expect((await setName('kiran', 'has space')).statusCode).toBe(400);
    const taken = await setName('priya', 'KIRAN.S');
    expect(taken.statusCode).toBe(409);
    expect((await setName('kiran', 'kiran.s')).statusCode).toBe(200); // keeping your own is fine
  });

  it('/team lists usernames so the UI can suggest them', async () => {
    await setName('kiran', 'kiran');
    const team = (await h.call('priya', 'GET', '/team')).json().team as { name: string; username: string | null }[];
    expect(team.find((u) => u.name === 'Kiran')!.username).toBe('kiran');
    expect(team.find((u) => u.name === 'Priya')!.username).toBeNull();
  });

  it('writing @username in a note tags that person, notifies only them, and never touches the WhatsApp provider', async () => {
    await setName('kiran', 'kiran');
    const { conversationId } = await h.firstContact();
    const sentBefore = h.provider.texts.length;
    const res = await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'Hey @Kiran, did the customer confirm the address?', mentionUserIds: [] });
    expect(res.statusCode).toBe(201);
    expect(res.json().note.mentions).toMatchObject([{ id: h.ids.kiran, name: 'Kiran', taggedByName: 'Priya' }]);
    expect((await notifs('kiran')).filter((n) => n.type === 'mention')).toHaveLength(1);
    expect(await notifs('manager')).toHaveLength(0);
    expect(h.provider.texts.length).toBe(sentBefore);
    expect((await pool.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND direction = 'outbound'", [conversationId])).rows[0].n).toBe(0);
  });

  it('merges ticked people with @names without double-notifying, and flags accept @names too', async () => {
    await setName('kiran', 'kiran');
    const { conversationId } = await h.firstContact();
    const messageId = (await pool.query('SELECT id FROM messages WHERE conversation_id = $1 LIMIT 1', [conversationId])).rows[0].id as string;
    await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'cc @kiran', mentionUserIds: [h.ids.kiran, h.ids.manager] });
    expect((await notifs('kiran')).filter((n) => n.type === 'mention')).toHaveLength(1);
    expect((await notifs('manager')).filter((n) => n.type === 'mention')).toHaveLength(1);
    {
      const f = await h.call('priya', 'POST', `/messages/${messageId}/flags`, { flag: 'input_needed', note: 'what do you think @kiran?', mentionUserIds: [] });
      expect(f.statusCode).toBe(201);
      expect(f.json().note.mentions.map((m: any) => m.name)).toEqual(['Kiran']);
    }
  });

  it('an @name nobody has is refused with a clear message, and nothing is saved', async () => {
    const { conversationId } = await h.firstContact();
    const res = await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: 'hi @ghost', mentionUserIds: [] });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toContain('@ghost');
    expect((await pool.query('SELECT count(*)::int AS n FROM internal_notes')).rows[0].n).toBe(0);
  });

  it('a switched-off colleague cannot be tagged by @name', async () => {
    await setName('kiran', 'kiran');
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [h.ids.kiran]);
    const { conversationId } = await h.firstContact();
    expect((await h.call('priya', 'POST', `/conversations/${conversationId}/notes`, { body: '@kiran', mentionUserIds: [] })).statusCode).toBe(422);
  });
});
