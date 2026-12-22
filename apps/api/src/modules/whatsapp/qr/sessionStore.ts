export type SessionStatus =
  | 'pairing' // showing a QR code, waiting for a scan
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'logged_out' // unlinked from the phone; a new scan is needed
  | 'qr_expired';

export interface WaSessionRow {
  id: string;
  label: string;
  status: SessionStatus;
  /** Digits only, e.g. 919876543210. Null until the QR has been scanned. */
  phone: string | null;
  businessNumberId: string | null;
  lastError: string | null;
  createdAt: Date;
  lastConnectedAt: Date | null;
}

export type SessionPatch = Partial<{
  status: SessionStatus;
  phone: string | null;
  businessNumberId: string | null;
  lastError: string | null;
  lastConnectedAt: Date;
}>;

export interface KeyEntry {
  type: string;
  id: string;
  /** Already encrypted. Null deletes the entry. */
  value: Buffer | null;
}

export interface SessionStore {
  create(label: string): Promise<WaSessionRow>;
  list(): Promise<WaSessionRow[]>;
  get(id: string): Promise<WaSessionRow | null>;
  update(id: string, patch: SessionPatch): Promise<void>;
  delete(id: string): Promise<void>;
  /** Another live session already linked to this phone, if any. */
  findActiveByPhone(phone: string, excludeId: string): Promise<WaSessionRow | null>;
  getKeys(sessionId: string, type: string, ids: string[]): Promise<Map<string, Buffer>>;
  setKeys(sessionId: string, entries: KeyEntry[]): Promise<void>;
  clearKeys(sessionId: string): Promise<void>;
}
