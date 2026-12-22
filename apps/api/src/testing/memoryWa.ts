import type { IngestStore } from '../modules/ingest/store.js';
import type { NumberRow, NumberStore } from '../modules/numbers/store.js';
import type { SessionPatch, SessionStore, WaSessionRow } from '../modules/whatsapp/qr/sessionStore.js';
import type { NormalizedMessage, NormalizedStatus } from '../modules/whatsapp/types.js';

export function createMemorySessionStore(): SessionStore & { rows: Map<string, WaSessionRow>; keys: Map<string, Buffer> } {
  const rows = new Map<string, WaSessionRow>();
  const keys = new Map<string, Buffer>();
  let n = 0;
  const k = (s: string, t: string, i: string) => `${s}|${t}|${i}`;
  return {
    rows,
    keys,
    async create(label) {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      const row: WaSessionRow = { id, label, status: 'pairing', phone: null, businessNumberId: null, lastError: null, createdAt: new Date(), lastConnectedAt: null };
      rows.set(id, row);
      return { ...row };
    },
    async list() {
      return [...rows.values()].map((r) => ({ ...r }));
    },
    async get(id) {
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    async update(id, patch: SessionPatch) {
      const r = rows.get(id);
      if (r) Object.assign(r, patch);
    },
    async delete(id) {
      rows.delete(id);
      for (const key of [...keys.keys()]) if (key.startsWith(`${id}|`)) keys.delete(key);
    },
    async findActiveByPhone(phone, excludeId) {
      return [...rows.values()].find((r) => r.phone === phone && r.id !== excludeId && r.status !== 'logged_out') ?? null;
    },
    async getKeys(sessionId, type, ids) {
      const out = new Map<string, Buffer>();
      for (const id of ids) {
        const v = keys.get(k(sessionId, type, id));
        if (v) out.set(id, v);
      }
      return out;
    },
    async setKeys(sessionId, entries) {
      for (const e of entries) {
        if (e.value) keys.set(k(sessionId, e.type, e.id), e.value);
        else keys.delete(k(sessionId, e.type, e.id));
      }
    },
    async clearKeys(sessionId) {
      for (const key of [...keys.keys()]) if (key.startsWith(`${sessionId}|`)) keys.delete(key);
    },
  };
}

export function createMemoryNumberStore(): NumberStore & { rows: NumberRow[] } {
  const rows: NumberRow[] = [];
  return {
    rows,
    async list() {
      return rows.map((r) => ({ ...r }));
    },
    async get(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async connect({ label, displayPhone, provider, providerNumberId }) {
      let r = rows.find((x) => x.provider === provider && x.providerNumberId === providerNumberId);
      if (!r) {
        r = { id: `num-${rows.length + 1}`, label, displayPhone, provider, providerNumberId, status: 'connected', conversationCount: 0, lastMessageAt: null };
        rows.push(r);
      }
      Object.assign(r, { label, displayPhone, status: 'connected' });
      return { ...r };
    },
    async setStatus(id, status) {
      const r = rows.find((x) => x.id === id);
      if (r) r.status = status;
    },
    async rename(id, label) {
      const r = rows.find((x) => x.id === id);
      if (r) r.label = label;
    },
    async remove(id) {
      const i = rows.findIndex((x) => x.id === id);
      if (i >= 0) rows.splice(i, 1);
    },
  };
}

export function createMemoryIngest(): IngestStore & { messages: NormalizedMessage[]; statuses: NormalizedStatus[]; statusOutcome: 'updated' | 'not_found' } {
  const messages: NormalizedMessage[] = [];
  const statuses: NormalizedStatus[] = [];
  const store = {
    messages,
    statuses,
    statusOutcome: 'updated' as 'updated' | 'not_found',
    async ingestMessage(m: NormalizedMessage) {
      const dup = messages.some((x) => x.externalId === m.externalId);
      if (!dup) messages.push(m);
      return { outcome: dup ? ('duplicate' as const) : ('stored' as const), customerId: 'c', conversationId: 'v', customerCreated: false, conversationCreated: false, identityConflict: false };
    },
    async applyStatus(s: NormalizedStatus) {
      statuses.push(s);
      return store.statusOutcome;
    },
    async findMedia() {
      return null;
    },
    async listRecentMessages() {
      return [];
    },
    async counts() {
      return { businessNumbers: 0, customers: 0, conversations: 0, messages: messages.length };
    },
  };
  return store;
}
