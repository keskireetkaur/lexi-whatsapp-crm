import { parseMetaWebhook } from './metaPayload.js';
import { verifySignature } from './signature.js';
import type {
  DownloadedMedia,
  NormalizedEvent,
  NumberCheck,
  SendTemplateInput,
  SendTextInput,
  WhatsAppProvider,
} from './types.js';

export interface MetaProviderOptions {
  appSecret: string;
  accessToken: string;
  graphVersion: string;
  /** Tests pass a fake here. Defaults to the real network. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Something went wrong talking to WhatsApp. The message is safe to show to an admin (it never contains the token). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

const GRAPH = 'https://graph.facebook.com';
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/**
 * The REAL WhatsApp connection: Meta's WhatsApp Business Cloud API, called directly (no paid provider).
 * Everything else in the app talks to the WhatsAppProvider interface, so this is the only file that knows Meta's URLs.
 */
export class MetaCloudProvider implements WhatsAppProvider {
  readonly name = 'meta';
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: MetaProviderOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  verifyRequest(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean {
    const header = headers['x-hub-signature-256'];
    const value = Array.isArray(header) ? header[0] : header;
    return verifySignature(this.opts.appSecret, rawBody, value);
  }

  parseWebhook(payload: unknown): NormalizedEvent[] {
    return parseMetaWebhook(payload);
  }

  async sendText(input: SendTextInput): Promise<{ externalId: string }> {
    return this.send(input.businessNumberId, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'text',
      text: { body: input.text },
    });
  }

  async sendTemplate(input: SendTemplateInput): Promise<{ externalId: string }> {
    return this.send(input.businessNumberId, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'template',
      template: {
        name: input.templateName,
        language: { code: input.languageCode },
        ...(input.variables.length > 0
          ? { components: [{ type: 'body', parameters: input.variables.map((text) => ({ type: 'text', text })) }] }
          : {}),
      },
    });
  }

  async checkNumber(providerNumberId: string): Promise<NumberCheck> {
    const data = await this.call('GET', `${encodeURIComponent(providerNumberId)}?fields=display_phone_number,verified_name`);
    const displayPhone = typeof data.display_phone_number === 'string' ? data.display_phone_number : undefined;
    if (!displayPhone) throw new ProviderError('WhatsApp did not return a phone number for this ID');
    return { displayPhone, verifiedName: typeof data.verified_name === 'string' ? data.verified_name : undefined };
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    // Two steps: ask for the file's temporary address, then download it (the token is needed for both).
    const info = await this.call('GET', encodeURIComponent(mediaId));
    const url = typeof info.url === 'string' ? info.url : '';
    if (!url.startsWith('https://')) throw new ProviderError('WhatsApp returned an unusable media address');
    const res = await this.request(url, { method: 'GET', headers: this.authHeaders() });
    if (!res.ok) throw new ProviderError(`Could not download the file (HTTP ${res.status})`, res.status);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_MEDIA_BYTES) throw new ProviderError('The file is too large to open here');
    const mimeType =
      typeof info.mime_type === 'string' ? info.mime_type : (res.headers.get('content-type') ?? 'application/octet-stream');
    return { data, mimeType };
  }

  // ---- internals ----

  private authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.opts.accessToken}` };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      const timedOut = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError';
      throw new ProviderError(timedOut ? 'WhatsApp did not answer in time' : 'Could not reach WhatsApp (network problem)');
    }
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await this.request(`${GRAPH}/${this.opts.graphVersion}/${path}`, {
      method,
      headers: { ...this.authHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; error_data?: { details?: string } };
    } & Record<string, unknown>;
    if (!res.ok || json.error) {
      const e = json.error;
      const detail = e?.error_data?.details ? ` (${e.error_data.details})` : '';
      throw new ProviderError(`${e?.message ?? `WhatsApp returned HTTP ${res.status}`}${detail}`, res.status, e?.code);
    }
    return json;
  }

  private async send(phoneNumberId: string, body: unknown): Promise<{ externalId: string }> {
    const json = (await this.call('POST', `${encodeURIComponent(phoneNumberId)}/messages`, body)) as {
      messages?: Array<{ id?: string }>;
    };
    const id = json.messages?.[0]?.id;
    if (!id) throw new ProviderError('WhatsApp accepted the request but returned no message ID');
    return { externalId: id };
  }
}
