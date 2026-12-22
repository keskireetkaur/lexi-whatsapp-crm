import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { parseMetaWebhook } from './metaPayload.js';
import { verifySignature } from './signature.js';
import type { DownloadedMedia, NormalizedEvent, NumberCheck, SendTemplateInput, SendTextInput, WhatsAppProvider } from './types.js';

// A small visible gradient picture, generated once, so images in the demo are not invisible.
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function makePlaceholderPng(width = 240, height = 150): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3); // first byte 0 = no filter
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = 18 + Math.round((x / width) * 60); // R
      row[2 + x * 3] = 140 + Math.round((y / height) * 90); // G
      row[3 + x * 3] = 126 + Math.round((x / width) * 40); // B
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PLACEHOLDER_PNG = makePlaceholderPng();

/**
 * Fake provider for development and tests. Touches no real WhatsApp number.
 * It checks webhook signatures exactly like the real one will.
 * It reads the same payload shape the real WhatsApp Cloud API sends.
 */
export class MockProvider implements WhatsAppProvider {
  readonly name = 'mock';

  constructor(private readonly appSecret: string) {}

  verifyRequest(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean {
    const header = headers['x-hub-signature-256'];
    const value = Array.isArray(header) ? header[0] : header;
    return verifySignature(this.appSecret, rawBody, value);
  }

  parseWebhook(payload: unknown): NormalizedEvent[] {
    return parseMetaWebhook(payload);
  }

  async checkNumber(providerNumberId: string): Promise<NumberCheck> {
    return { displayPhone: providerNumberId, verifiedName: 'Demo number (simulated)' };
  }

  async sendTemplate(_input: SendTemplateInput): Promise<{ externalId: string }> {
    return { externalId: `mock-${randomUUID()}` };
  }

  /** Returns a small placeholder picture so the dashboard can be tried without a real number. */
  async downloadMedia(_mediaId: string): Promise<DownloadedMedia> {
    return { data: PLACEHOLDER_PNG, mimeType: 'image/png' };
  }

  async sendText(_input: SendTextInput): Promise<{ externalId: string }> {
    return { externalId: `mock-${randomUUID()}` };
  }
}
