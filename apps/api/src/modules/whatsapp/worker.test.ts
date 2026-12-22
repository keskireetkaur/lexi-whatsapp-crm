import { describe, expect, it } from 'vitest';
import { createMemoryWebhookEvents } from '../../testing/memoryWebhookEvents.js';
import { processPending } from './worker.js';

describe('processPending', () => {
  it('handles pending events once and marks them processed', async () => {
    const store = createMemoryWebhookEvents();
    await store.insertIfNew('whatsapp', 'a', { n: 1 });
    await store.insertIfNew('whatsapp', 'b', { n: 2 });
    const seen: unknown[] = [];

    const first = await processPending(store, async (e) => void seen.push(e.payload));
    expect(first).toEqual({ processed: 2, failed: 0 });
    expect(seen).toHaveLength(2);

    const second = await processPending(store, async () => undefined);
    expect(second).toEqual({ processed: 0, failed: 0 });
  });

  it('records the error, keeps going, and retries a failed event', async () => {
    const store = createMemoryWebhookEvents();
    await store.insertIfNew('whatsapp', 'bad', { bad: true });
    await store.insertIfNew('whatsapp', 'good', { bad: false });
    let calls = 0;

    const handler = async (e: { payload: unknown }) => {
      if ((e.payload as { bad: boolean }).bad && calls++ === 0) throw new Error('boom');
    };

    const first = await processPending(store, handler);
    expect(first).toEqual({ processed: 1, failed: 1 });
    expect(store.rows.find((r) => r.dedupeKey === 'bad')?.error).toBe('boom');

    const second = await processPending(store, handler);
    expect(second).toEqual({ processed: 1, failed: 0 });
    expect(store.rows.find((r) => r.dedupeKey === 'bad')?.error).toBeNull();
  });

  it('gives up after the maximum number of attempts', async () => {
    const store = createMemoryWebhookEvents();
    await store.insertIfNew('whatsapp', 'always-fails', {});
    const handler = async () => {
      throw new Error('nope');
    };
    await processPending(store, handler, { maxAttempts: 2 });
    await processPending(store, handler, { maxAttempts: 2 });
    const third = await processPending(store, handler, { maxAttempts: 2 });
    expect(third).toEqual({ processed: 0, failed: 0 });
    expect(await store.countStuck(2)).toBe(1);
  });
});
