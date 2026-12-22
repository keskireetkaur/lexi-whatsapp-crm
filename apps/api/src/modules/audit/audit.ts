import type { AuditEntry, Stores } from '../auth/store.js';

/** Writes to the audit log. A failure here must never break the user's request. */
export async function audit(stores: Stores, entry: AuditEntry): Promise<void> {
  try {
    await stores.audit.record(entry);
  } catch (err) {
    console.error('Audit log write failed:', (err as Error).message);
  }
}
