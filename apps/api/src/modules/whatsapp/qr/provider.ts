import { ProviderError } from '../metaProvider.js';
import type { DownloadedMedia, NormalizedEvent, NumberCheck, SendTemplateInput, SendTextInput, WhatsAppProvider } from '../types.js';
import type { ConnectionManager } from './manager.js';

/**
 * WhatsApp through numbers linked by QR code (like WhatsApp Web).
 * Messages arrive over the live connection, not webhooks, so the webhook methods do nothing.
 */
export class BaileysProvider implements WhatsAppProvider {
  readonly name = 'baileys';
  /** No 24-hour rule here: an employee can reply to any chat at any time. */
  readonly enforcesServiceWindow = false;

  constructor(private readonly manager: ConnectionManager) {}

  verifyRequest(): boolean {
    return false;
  }
  parseWebhook(): NormalizedEvent[] {
    return [];
  }
  sendText(input: SendTextInput): Promise<{ externalId: string }> {
    return this.manager.sendText(input.businessNumberId, input.to, input.text, input.clientMessageId);
  }
  async sendTemplate(_input: SendTemplateInput): Promise<{ externalId: string }> {
    throw new ProviderError('Template messages do not exist for QR-linked numbers');
  }
  checkNumber(providerNumberId: string): Promise<NumberCheck> {
    return this.manager.checkNumber(providerNumberId);
  }
  downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    return this.manager.readMedia(mediaId);
  }
  markRead(input: { businessNumberId: string; keys: { externalId: string; remoteJid: string | null; to: string }[] }): Promise<void> {
    return this.manager.markRead(input.businessNumberId, input.keys);
  }
}
