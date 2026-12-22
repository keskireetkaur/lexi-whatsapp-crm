import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createMemorySessionStore } from '../../../testing/memoryWa.js';
import { usePgAuthState } from './authState.js';

describe('encrypted auth state', () => {
  it('creates fresh credentials, saves them encrypted, and loads the same ones next time', async () => {
    const store = createMemorySessionStore();
    const key = randomBytes(32);
    const first = await usePgAuthState(store, 's1', key);
    await first.saveCreds();
    const raw = store.keys.get('s1|creds|creds')!;
    expect(raw.toString('utf8')).not.toContain('noiseKey');

    const second = await usePgAuthState(store, 's1', key);
    expect(second.state.creds.registrationId).toBe(first.state.creds.registrationId);
    expect(Buffer.from(second.state.creds.noiseKey.private).equals(Buffer.from(first.state.creds.noiseKey.private))).toBe(true);
  });

  it('stores, reads and deletes signal keys', async () => {
    const store = createMemorySessionStore();
    const { state } = await usePgAuthState(store, 's1', randomBytes(32));
    const pair = { public: Buffer.from([1, 2, 3]), private: Buffer.from([4, 5, 6]) };
    await state.keys.set({ 'pre-key': { '7': pair, '8': pair } });
    const got = await state.keys.get('pre-key', ['7', '9']);
    expect(Object.keys(got)).toEqual(['7']);
    expect(Buffer.from(got['7']!.private).equals(Buffer.from([4, 5, 6]))).toBe(true);
    await state.keys.set({ 'pre-key': { '7': null } });
    expect(Object.keys(await state.keys.get('pre-key', ['7', '8']))).toEqual(['8']);
  });

  it('cannot be read with a different key', async () => {
    const store = createMemorySessionStore();
    const a = await usePgAuthState(store, 's1', randomBytes(32));
    await a.saveCreds();
    await expect(usePgAuthState(store, 's1', randomBytes(32))).rejects.toThrow();
  });
});
