import { describe, expect, it } from 'vitest';
import { MockProvider } from '../whatsapp/mockProvider.js';
import { buildInboundTextPayload, buildStatusPayload } from '../whatsapp/samplePayloads.js';
import { createEventHandler } from './processor.js';
import type { IngestResult, IngestStore } from './store.js';
import type { NormalizedMessage, NormalizedStatus } from '../whatsapp/types.js';

function stubStore(fail = false, statusOutcome: 'updated' | 'ignored' | 'not_found' = 'updated') {
  const saved: NormalizedMessage[] = [];
  const statuses: NormalizedStatus[] = [];
  const store: IngestStore = {
    async ingestMessage(m): Promise<IngestResult> {
      if (fail) throw new Error('db down');
      saved.push(m);
      return {
        outcome: 'stored',
        customerId: 'c',
        conversationId: 'v',
        customerCreated: true,
        conversationCreated: true,
        identityConflict: false,
      };
    },
    async applyStatus(s) {
      statuses.push(s);
      return statusOutcome;
    },
    async findMedia() {
      return null;
    },
    async listRecentMessages() {
      return [];
    },
    async counts() {
      return { businessNumbers: 0, customers: 0, conversations: 0, messages: 0 };
    },
  };
  return { store, saved, statuses };
}

const event = (payload: unknown) => ({ id: 'e1', provider: 'whatsapp', payload, attempts: 1 });

describe('createEventHandler', () => {
  it('saves each incoming message', async () => {
    const { store, saved } = stubStore();
    const handle = createEventHandler(new MockProvider('secret-1234'), store);
    await handle(event(buildInboundTextPayload({ phoneNumberId: 'pn', waId: '919876543210', text: 'hi' })));
    expect(saved).toHaveLength(1);
    expect(saved[0]?.text).toBe('hi');
  });

  it('applies delivery status updates', async () => {
    const { store, saved, statuses } = stubStore();
    const handle = createEventHandler(new MockProvider('secret-1234'), store);
    await handle(event(buildStatusPayload({ phoneNumberId: 'pn', messageId: 'm', recipientId: '919876543210', status: 'read' })));
    expect(saved).toHaveLength(0);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ externalId: 'm', status: 'read' });
  });

  it('lets errors through so the worker can retry the event', async () => {
    const { store } = stubStore(true);
    const handle = createEventHandler(new MockProvider('secret-1234'), store);
    await expect(
      handle(event(buildInboundTextPayload({ phoneNumberId: 'pn', waId: '919876543210', text: 'hi' }))),
    ).rejects.toThrow('db down');
  });

  it('retries a fresh status for a message we have not saved yet', async () => {
    const { store } = stubStore(false, 'not_found');
    const handle = createEventHandler(new MockProvider('secret-1234'), store);
    const fresh = buildStatusPayload({ phoneNumberId: 'pn', messageId: 'm', recipientId: '919876543210', status: 'delivered' });
    await expect(handle(event(fresh))).rejects.toThrow('will retry');
  });

  it('skips an old status for a message we never had', async () => {
    const { store } = stubStore(false, 'not_found');
    const handle = createEventHandler(new MockProvider('secret-1234'), store);
    const old = buildStatusPayload({
      phoneNumberId: 'pn',
      messageId: 'm',
      recipientId: '919876543210',
      status: 'delivered',
      timestamp: Math.floor(Date.now() / 1000) - 3600,
    });
    await expect(handle(event(old))).resolves.toBeUndefined();
  });
});
