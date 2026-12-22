import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState } from '@whiskeysockets/baileys';
import { decrypt, encrypt } from './crypto.js';
import type { KeyEntry, SessionStore } from './sessionStore.js';

const seal = (value: unknown, key: Buffer) => encrypt(Buffer.from(JSON.stringify(value, BufferJSON.replacer), 'utf8'), key);
const unseal = (blob: Buffer, key: Buffer) => JSON.parse(decrypt(blob, key).toString('utf8'), BufferJSON.reviver);

/**
 * Baileys keeps a login's secrets (identity, session and encryption keys) in an "auth state".
 * This one stores everything in Postgres, encrypted, so a server restart never needs a new QR scan.
 */
export async function usePgAuthState(
  store: SessionStore,
  sessionId: string,
  encryptionKey: Buffer,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const stored = (await store.getKeys(sessionId, 'creds', ['creds'])).get('creds');
  const creds: AuthenticationCreds = stored ? unseal(stored, encryptionKey) : initAuthCreds();

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const rows = await store.getKeys(sessionId, type, ids);
        const out: Record<string, any> = {};
        for (const id of ids) {
          const blob = rows.get(id);
          if (!blob) continue;
          let value = unseal(blob, encryptionKey);
          if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
          out[id] = value;
        }
        return out as any;
      },
      set: async (data) => {
        const entries: KeyEntry[] = [];
        for (const type of Object.keys(data)) {
          const bucket = (data as Record<string, Record<string, unknown> | undefined>)[type] ?? {};
          for (const id of Object.keys(bucket)) {
            const value = bucket[id];
            entries.push({ type, id, value: value ? seal(value, encryptionKey) : null });
          }
        }
        await store.setKeys(sessionId, entries);
      },
    },
  };

  let saving: Promise<void> = Promise.resolve();
  const saveCreds = () => {
    // One save at a time, always writing the latest state.
    saving = saving.catch(() => undefined).then(() => store.setKeys(sessionId, [{ type: 'creds', id: 'creds', value: seal(creds, encryptionKey) }]));
    return saving;
  };
  return { state, saveCreds };
}
