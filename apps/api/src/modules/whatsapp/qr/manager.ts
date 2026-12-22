import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DisconnectReason, generateMessageID, jidDecode, toNumber, type AuthenticationState, type WAMessage } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import type { IngestStore } from '../../ingest/store.js';
import type { NumberStore } from '../../numbers/store.js';
import { ProviderError } from '../metaProvider.js';
import { normalizePhone } from '../phone.js';
import type { MessageSource } from '../types.js';
import { usePgAuthState } from './authState.js';
import { convertMessage } from './convert.js';
import type { SessionStatus, SessionStore, WaSessionRow } from './sessionStore.js';

/** The small part of a Baileys socket that we use. Tests supply a fake one. */
export interface SocketLike {
  ev: { on(event: string, listener: (arg: any) => void): unknown };
  readonly user?: { id?: string; phoneNumber?: string } | undefined;
  sendMessage(jid: string, content: { text: string }, options?: { messageId?: string }): Promise<{ key?: { id?: string | null } } | undefined>;
  readMessages(keys: { remoteJid: string; id: string; fromMe: boolean }[]): Promise<void>;
  logout(msg?: string): Promise<void>;
  end(error: Error | undefined): unknown;
  lidToPhone?(lid: string): Promise<string | null>;
  downloadMedia?(msg: WAMessage): Promise<Buffer>;
}
export type SocketFactory = (state: AuthenticationState) => SocketLike;

type LogFn = (level: 'info' | 'warn' | 'error', info: Record<string, unknown>, msg: string) => void;

export interface ManagerDeps {
  sessions: SessionStore;
  numbers: NumberStore;
  ingest: IngestStore;
  encryptionKey: Buffer;
  mediaDir: string;
  makeSocket: SocketFactory;
  log?: LogFn;
  /** Minimum pause between two messages sent from one number. Keeps sending at human speed. */
  sendGapMs?: number;
  reconnectBaseMs?: number;
  /** How many QR codes to show before giving up and asking the admin to press "New QR". */
  maxQrRounds?: number;
  newMessageId?: () => string;
}

interface Runtime {
  id: string;
  sock: SocketLike | null;
  phone: string | null;
  connected: boolean;
  qrDataUrl: string | null;
  qrRounds: number;
  attempts: number;
  stopping: boolean;
  timer: NodeJS.Timeout | null;
  chain: Promise<void>;
  sendChain: Promise<unknown>;
  lastSendAt: number;
  /** Resolves once the number's phone is known, so messages that arrive during linking wait instead of being lost. */
  ready: Promise<void>;
  markReady: () => void;
}

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const SAFE_ID = /^[\w-]{4,128}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** WhatsApp's numeric message status -> ours. 1 (pending) is ignored. */
function mapStatus(n: number): 'sent' | 'delivered' | 'read' | 'failed' | null {
  if (n === 0) return 'failed';
  if (n === 2) return 'sent';
  if (n === 3) return 'delivered';
  if (n === 4 || n === 5) return 'read';
  return null;
}

export class ConnectionManager {
  private runtimes = new Map<string, Runtime>();
  /** IDs of messages we are sending from the dashboard, so their echo is not saved twice. */
  private ownSends = new Map<string, number>();
  private readonly log: LogFn;
  private readonly sendGapMs: number;
  private readonly reconnectBaseMs: number;
  private readonly maxQrRounds: number;
  private readonly newMessageId: () => string;

  constructor(private readonly deps: ManagerDeps) {
    this.log = deps.log ?? (() => undefined);
    this.sendGapMs = deps.sendGapMs ?? 1200;
    this.reconnectBaseMs = deps.reconnectBaseMs ?? 2000;
    this.maxQrRounds = deps.maxQrRounds ?? 6;
    this.newMessageId = deps.newMessageId ?? generateMessageID;
  }

  // ---------- starting and stopping ----------

  /** On server start: reconnect every number that was linked before. Numbers that never finished linking need a new QR. */
  async startAll(): Promise<void> {
    for (const s of await this.deps.sessions.list()) {
      if (s.status === 'logged_out') continue;
      if (!s.phone) {
        await this.deps.sessions.update(s.id, { status: 'qr_expired' });
        continue;
      }
      await this.start(s.id, s.phone);
    }
  }

  /** Starts linking a new number. The QR code appears in list() within a few seconds. */
  async link(label: string): Promise<WaSessionRow> {
    const row = await this.deps.sessions.create(label);
    await this.start(row.id, null);
    return row;
  }

  /** Shows a fresh QR code for a number that has not been linked yet. */
  async refreshQr(id: string): Promise<boolean> {
    const s = await this.deps.sessions.get(id);
    if (!s || s.phone) return false;
    const old = this.runtimes.get(id);
    if (old) await this.stop(old);
    await this.deps.sessions.update(id, { status: 'pairing', lastError: null });
    await this.start(id, null);
    return true;
  }

  /** Unlinks the number from WhatsApp (it disappears from the phone's Linked Devices) and removes the saved login. */
  async unlink(id: string): Promise<boolean> {
    const s = await this.deps.sessions.get(id);
    if (!s) return false;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.stopping = true;
      if (rt.timer) clearTimeout(rt.timer);
      try {
        await rt.sock?.logout();
      } catch (err) {
        this.log('warn', { err: (err as Error).message }, 'logout failed while unlinking; removing the saved login anyway');
      }
      this.runtimes.delete(id);
    }
    if (s.businessNumberId) await this.deps.numbers.setStatus(s.businessNumberId, 'disconnected');
    await this.deps.sessions.delete(id);
    return true;
  }

  async shutdown(): Promise<void> {
    for (const rt of this.runtimes.values()) await this.stop(rt);
  }

  private async stop(rt: Runtime): Promise<void> {
    rt.stopping = true;
    rt.connected = false;
    if (rt.timer) clearTimeout(rt.timer);
    try {
      await rt.sock?.end(undefined);
    } catch {
      /* already closed */
    }
    rt.sock = null;
    this.runtimes.delete(rt.id);
  }

  private async start(id: string, phone: string | null): Promise<void> {
    let markReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    if (phone) markReady();
    const rt: Runtime = {
      ready,
      markReady,
      id,
      sock: null,
      phone,
      connected: false,
      qrDataUrl: null,
      qrRounds: 0,
      attempts: 0,
      stopping: false,
      timer: null,
      chain: Promise.resolve(),
      sendChain: Promise.resolve(),
      lastSendAt: 0,
    };
    this.runtimes.set(id, rt);
    await this.connect(rt);
  }

  private async connect(rt: Runtime): Promise<void> {
    if (rt.stopping) return;
    try {
      const { state, saveCreds } = await usePgAuthState(this.deps.sessions, rt.id, this.deps.encryptionKey);
      const sock = this.deps.makeSocket(state);
      rt.sock = sock;
      if (rt.phone) await this.deps.sessions.update(rt.id, { status: 'connecting' });

      sock.ev.on('creds.update', () => {
        saveCreds().catch((err) => this.log('error', { err: (err as Error).message }, 'could not save WhatsApp login'));
      });
      sock.ev.on('connection.update', (u) => void this.onConnection(rt, sock, u).catch((err) => this.log('error', { err: (err as Error).message }, 'connection update failed')));
      sock.ev.on('messages.upsert', (arg) => {
        if (rt.sock !== sock) return;
        for (const m of arg.messages as WAMessage[]) {
          if (m.key.id && this.ownSends.has(m.key.id)) continue;
          const live = arg.type === 'notify' || this.isRecent(m);
          this.enqueue(rt, () => this.ingestOne(rt, sock, m, live ? 'live' : 'history'));
        }
      });
      sock.ev.on('messaging-history.set', (arg) => {
        if (rt.sock !== sock) return;
        // WhatsApp sends newest first; save oldest first so "last message" bookkeeping comes out right.
        const msgs = [...(arg.messages as WAMessage[])].sort((a, b) => toNumber(a.messageTimestamp as number) - toNumber(b.messageTimestamp as number));
        this.log('info', { count: msgs.length, isLatest: arg.isLatest, progress: arg.progress, syncType: arg.syncType }, 'whatsapp history chunk received');
        for (const m of msgs) this.enqueue(rt, () => this.ingestOne(rt, sock, m, 'history'));
      });
      sock.ev.on('messages.update', (updates) => {
        if (rt.sock !== sock) return;
        for (const u of updates as { key: { id?: string | null; fromMe?: boolean | null }; update?: { status?: number | null } }[]) {
          if (!u.key.fromMe || !u.key.id || u.update?.status == null) continue;
          const status = mapStatus(u.update.status);
          if (status) void this.applyStatus(u.key.id, status, 0);
        }
      });
    } catch (err) {
      this.log('error', { err: (err as Error).message }, 'could not start WhatsApp connection');
      await this.deps.sessions.update(rt.id, { status: 'disconnected', lastError: `Could not start: ${(err as Error).message}`.slice(0, 500) });
    }
  }

  // ---------- connection events ----------

  private async onConnection(rt: Runtime, sock: SocketLike, u: { connection?: string; qr?: string; lastDisconnect?: { error?: unknown } }): Promise<void> {
    if (rt.sock !== sock || rt.stopping) return;
    if (u.qr) {
      rt.qrDataUrl = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
      rt.qrRounds++;
      rt.attempts = 0; // we reached WhatsApp, so the connection itself works
      await this.deps.sessions.update(rt.id, { status: 'pairing', lastError: null });
    }
    if (u.connection === 'open') await this.onOpen(rt, sock);
    if (u.connection === 'close') await this.onClose(rt, sock, u.lastDisconnect?.error);
  }

  private async onOpen(rt: Runtime, sock: SocketLike): Promise<void> {
    const session = await this.deps.sessions.get(rt.id);
    if (!session) return;
    const jid = sock.user?.phoneNumber ?? sock.user?.id;
    const normalized = jid && !jid.endsWith('@lid') ? normalizePhone(jidDecode(jid)?.user) : undefined;
    if (!normalized) {
      await this.deps.sessions.update(rt.id, { status: 'disconnected', lastError: 'Connected, but WhatsApp did not tell us the phone number' });
      return;
    }
    const phone = normalized.slice(1);
    // WhatsApp starts sending chat history the moment we connect, so the phone must be known straight away.
    rt.phone = phone;
    rt.markReady();

    const clash = await this.deps.sessions.findActiveByPhone(phone, rt.id);
    if (clash) {
      // The same phone was already linked. Undo this duplicate link.
      rt.phone = null;
      rt.stopping = true;
      await sock.logout().catch(() => undefined);
      await this.deps.sessions.clearKeys(rt.id);
      await this.deps.sessions.update(rt.id, { status: 'logged_out', lastError: `+${phone} is already linked as "${clash.label}"` });
      this.runtimes.delete(rt.id);
      return;
    }

    let numberId = session.businessNumberId;
    if (numberId) await this.deps.numbers.setStatus(numberId, 'connected');
    else numberId = (await this.deps.numbers.connect({ label: session.label, displayPhone: `+${phone}`, provider: 'baileys', providerNumberId: phone })).id;

    rt.connected = true;
    rt.qrDataUrl = null;
    rt.qrRounds = 0;
    rt.attempts = 0;
    await this.deps.sessions.update(rt.id, { status: 'connected', phone, businessNumberId: numberId, lastError: null, lastConnectedAt: new Date() });
    this.log('info', { phone }, 'whatsapp number connected');
  }

  private async onClose(rt: Runtime, sock: SocketLike, error: unknown): Promise<void> {
    rt.sock = null;
    rt.connected = false;
    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    const session = await this.deps.sessions.get(rt.id);
    if (!session) return;
    const setNumber = async (status: 'connected' | 'disconnected') => {
      if (session.businessNumberId) await this.deps.numbers.setStatus(session.businessNumberId, status);
    };

    if (code === DisconnectReason.loggedOut) {
      // Removed from the phone's Linked Devices. Reconnecting cannot work; a new QR scan is needed.
      await this.deps.sessions.clearKeys(rt.id);
      await this.deps.sessions.update(rt.id, { status: 'logged_out', lastError: 'This number was unlinked from the phone. Link it again with a new QR code.' });
      await setNumber('disconnected');
      this.runtimes.delete(rt.id);
      this.log('warn', { sessionId: rt.id }, 'whatsapp number logged out');
      return;
    }
    if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) {
      const why = code === DisconnectReason.forbidden ? 'WhatsApp refused this connection (the number may be restricted)' : 'Another connection replaced this one';
      await this.deps.sessions.update(rt.id, { status: 'disconnected', lastError: why });
      await setNumber('disconnected');
      this.runtimes.delete(rt.id);
      this.log('warn', { sessionId: rt.id, code }, why);
      return;
    }
    if (code === DisconnectReason.restartRequired) {
      // Normal right after a QR scan: WhatsApp asks for one fresh connection.
      await this.connect(rt);
      return;
    }
    if (!rt.phone) {
      // Still waiting for the QR scan.
      // No QR at all (for example no internet) must not turn into a tight retry loop.
      if (rt.qrRounds >= this.maxQrRounds || rt.attempts >= 6) {
        await this.deps.sessions.update(rt.id, {
          status: 'qr_expired',
          lastError: rt.qrRounds === 0 ? 'Could not reach WhatsApp. Check the internet connection, then press New QR.' : null,
        });
        this.runtimes.delete(rt.id);
        return;
      }
      const wait = rt.qrRounds === 0 ? Math.min(this.reconnectBaseMs * 2 ** rt.attempts, 30_000) : 0;
      rt.attempts++;
      if (wait === 0) await this.connect(rt);
      else {
        rt.timer = setTimeout(() => void this.connect(rt), wait);
        rt.timer.unref?.();
      }
      return;
    }
    // Network drop or WhatsApp hiccup: try again with growing pauses.
    const delay = Math.min(this.reconnectBaseMs * 2 ** rt.attempts, 60_000);
    rt.attempts++;
    await this.deps.sessions.update(rt.id, { status: 'reconnecting' });
    await setNumber('disconnected');
    this.log('warn', { sessionId: rt.id, code, retryInMs: delay }, 'whatsapp connection lost; will retry');
    rt.timer = setTimeout(() => void this.connect(rt), delay);
    rt.timer.unref?.();
  }

  // ---------- receiving ----------

  private isRecent(m: WAMessage): boolean {
    return Date.now() - toNumber(m.messageTimestamp as number) * 1000 < 120_000;
  }

  /** Messages for one number are saved strictly one after another, in order. */
  private enqueue(rt: Runtime, job: () => Promise<void>): void {
    rt.chain = rt.chain.then(job).catch((err) => this.log('error', { err: (err as Error).message }, 'could not save WhatsApp message'));
  }

  private async ingestOne(rt: Runtime, sock: SocketLike, m: WAMessage, source: MessageSource): Promise<void> {
    if (!rt.phone) {
      // Still linking: wait (up to 30 seconds) for the phone number instead of dropping the message.
      await Promise.race([rt.ready, sleep(30_000)]);
      if (!rt.phone) return;
    }
    const converted = await convertMessage(m, {
      businessNumberId: rt.phone,
      source,
      resolvePn: sock.lidToPhone ? (lid) => sock.lidToPhone!(lid) : undefined,
    });
    if (!converted) return;
    const { message } = converted;

    if (converted.hasMedia) {
      // Files are only fetched for fresh messages; old ones have usually expired on WhatsApp's side.
      let saved = false;
      if (source !== 'history' && sock.downloadMedia && SAFE_ID.test(message.externalId)) {
        try {
          const data = await sock.downloadMedia(m);
          if (data.length <= MAX_MEDIA_BYTES) {
            await mkdir(this.deps.mediaDir, { recursive: true });
            await writeFile(join(this.deps.mediaDir, message.externalId), data);
            message.mediaId = message.externalId;
            saved = true;
          }
        } catch (err) {
          this.log('warn', { err: (err as Error).message, type: message.type }, 'could not download media');
        }
      }
      if (!saved && !message.text) message.text = `[${message.type} not available]`;
    }

    const result = await this.deps.ingest.ingestMessage(message, 'baileys');
    this.log('info', { outcome: result.outcome, source: message.source, direction: message.direction }, 'whatsapp message saved');
  }

  private async applyStatus(externalId: string, status: 'sent' | 'delivered' | 'read' | 'failed', tries: number): Promise<void> {
    try {
      const outcome = await this.deps.ingest.applyStatus({ externalId, status, timestamp: new Date() });
      // The update can beat our own bookkeeping by a moment; try again shortly.
      if (outcome === 'not_found' && tries < 3) {
        const t = setTimeout(() => void this.applyStatus(externalId, status, tries + 1), 1500);
        t.unref?.();
      }
    } catch (err) {
      this.log('error', { err: (err as Error).message }, 'could not apply delivery status');
    }
  }

  // ---------- sending and reading ----------

  private byPhone(phone: string): Runtime | undefined {
    for (const rt of this.runtimes.values()) if (rt.phone === phone) return rt;
    return undefined;
  }

  private requireConnected(phone: string): Runtime & { sock: SocketLike } {
    const rt = this.byPhone(phone);
    if (!rt || !rt.connected || !rt.sock) throw new ProviderError('This WhatsApp number is not connected right now');
    return rt as Runtime & { sock: SocketLike };
  }

  async sendText(phone: string, to: string, text: string, clientMessageId?: string): Promise<{ externalId: string }> {
    const rt = this.requireConnected(phone);
    const id = clientMessageId && SAFE_ID.test(clientMessageId) ? clientMessageId : this.newMessageId();
    // Normally a phone number; customers WhatsApp knows only by its internal id (LID) are addressed by their full address.
    const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;
    this.rememberOwn(id);
    const run = async () => {
      const wait = rt.lastSendAt + this.sendGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      rt.lastSendAt = Date.now();
      const sock = this.requireConnected(phone).sock;
      const res = await sock.sendMessage(jid, { text }, { messageId: id });
      return { externalId: res?.key?.id ?? id };
    };
    const p = rt.sendChain.then(run, run);
    rt.sendChain = p.catch(() => undefined);
    return p;
  }

  /** Sends read receipts, so the customer sees blue ticks. */
  async markRead(phone: string, keys: { externalId: string; remoteJid: string | null; to: string }[]): Promise<void> {
    const rt = this.requireConnected(phone);
    if (keys.length === 0) return;
    await rt.sock.readMessages(keys.map((k) => ({ remoteJid: k.remoteJid ?? `${k.to}@s.whatsapp.net`, id: k.externalId, fromMe: false })));
  }

  async checkNumber(phone: string): Promise<{ displayPhone: string }> {
    this.requireConnected(phone);
    return { displayPhone: `+${phone}` };
  }

  async readMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
    if (!SAFE_ID.test(mediaId)) throw new ProviderError('Invalid media id');
    try {
      return { data: await readFile(join(this.deps.mediaDir, mediaId)), mimeType: '' };
    } catch {
      throw new ProviderError('This file was not saved (it may have been sent before the number was linked)');
    }
  }

  private rememberOwn(id: string): void {
    const now = Date.now();
    this.ownSends.set(id, now);
    if (this.ownSends.size > 500) for (const [k, t] of this.ownSends) if (now - t > 10 * 60_000) this.ownSends.delete(k);
  }

  // ---------- for the screen ----------

  async list(): Promise<Array<WaSessionRow & { qrDataUrl: string | null }>> {
    const rows = await this.deps.sessions.list();
    return rows.map((r) => ({ ...r, qrDataUrl: r.status === 'pairing' ? (this.runtimes.get(r.id)?.qrDataUrl ?? null) : null }));
  }

  statusOf(phone: string): SessionStatus | null {
    const rt = this.byPhone(phone);
    return rt ? (rt.connected ? 'connected' : 'reconnecting') : null;
  }
}
