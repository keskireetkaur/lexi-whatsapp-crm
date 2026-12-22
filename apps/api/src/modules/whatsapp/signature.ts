import { createHmac, timingSafeEqual } from 'node:crypto';

/** Meta signs every webhook body: "sha256=" + HMAC-SHA256(app secret, raw body). */
export function signBody(secret: string, rawBody: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export function safeEqualStrings(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function verifySignature(secret: string, rawBody: string, header: string | undefined): boolean {
  if (!header) return false;
  return safeEqualStrings(signBody(secret, rawBody), header);
}
