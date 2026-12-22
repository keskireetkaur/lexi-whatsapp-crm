import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../config.js';
import { buildInboundMediaPayload, buildInboundTextPayload, buildStatusPayload } from '../modules/whatsapp/samplePayloads.js';
import { signBody } from '../modules/whatsapp/signature.js';

async function send(url: string, secret: string, raw: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(secret, raw) },
    body: raw,
  });
  console.log(`Server answered ${res.status}: ${await res.text()}`);
}

async function main() {
  const config = loadConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question: string, fallback: string) =>
    (await rl.question(`${question} [${fallback}]: `)).trim() || fallback;

  console.log('Simulating a WhatsApp customer message. Press Enter to accept the value in [brackets].\n');
  const kind = (await ask('Type: text, image, document or status', 'text')).toLowerCase();
  const url = `http://localhost:${config.PORT}/webhooks/whatsapp`;

  if (kind === 'status') {
    // Pretends WhatsApp reports on a message WE sent. Get the ID from /webhooks/whatsapp/ingested (externalId).
    const messageId = await ask('externalId of the message we sent', '');
    const waId = await ask('Customer phone (digits, with country code)', '919876543210');
    const phoneNumberId = await ask('Business number ID', 'test-number-1');
    const status = (await ask('Status: sent, delivered, read or failed', 'delivered')) as 'sent' | 'delivered' | 'read' | 'failed';
    if (!messageId) throw new Error('A message ID is required');
    await send(url, config.WHATSAPP_APP_SECRET, JSON.stringify(buildStatusPayload({ phoneNumberId, messageId, recipientId: waId, status })));
    rl.close();
    return;
  }

  const waId = await ask('Customer phone (digits, with country code)', '919876543210');
  const name = await ask('Customer name', 'Test Customer');
  const text = await ask(kind === 'text' ? 'Message' : 'Caption', 'Hi, I would like a demo of Lexi');
  const phoneNumberId = await ask('Business number ID', 'test-number-1');

  const payload =
    kind === 'image' || kind === 'document'
      ? buildInboundMediaPayload({ phoneNumberId, waId, name, kind, caption: text, filename: kind === 'document' ? 'contract.pdf' : undefined })
      : buildInboundTextPayload({ phoneNumberId, waId, name, text });
  const raw = JSON.stringify(payload);
  await send(url, config.WHATSAPP_APP_SECRET, raw);

  const again = (await ask('Send the exact same message again to test duplicate protection? (y/n)', 'n')).toLowerCase();
  rl.close();
  if (again === 'y') await send(url, config.WHATSAPP_APP_SECRET, raw);
}

main().catch((err: Error) => {
  console.error(`\nFailed: ${err.message}`);
  console.error('Is the server running (npm run dev) in another window?');
  process.exit(1);
});
