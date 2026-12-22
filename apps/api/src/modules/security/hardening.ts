import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.js';

/** Counts requests per IP in fixed one-minute windows (in memory, resets on restart). */
export class RequestLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly perMinute: number, private readonly now: () => number = () => Date.now()) {}

  /** Returns 0 when the request is allowed, or the seconds to wait when it is not. */
  hit(key: string): number {
    const t = this.now();
    if (this.windows.size > 20_000) for (const [k, w] of this.windows) if (t - w.start >= 60_000) this.windows.delete(k);
    const w = this.windows.get(key);
    if (!w || t - w.start >= 60_000) {
      this.windows.set(key, { start: t, count: 1 });
      return 0;
    }
    w.count += 1;
    return w.count > this.perMinute ? Math.max(1, Math.ceil((60_000 - (t - w.start)) / 1000)) : 0;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'", // the app is one page with its script inline
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Security headers on every response, plus a per-IP request limit. WhatsApp webhooks and health checks are never limited. */
export function installHardening(app: FastifyInstance, config: Config): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Content-Security-Policy', CSP);
    if (config.NODE_ENV === 'production') reply.header('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    return payload;
  });

  if (config.RATE_LIMIT_PER_MIN > 0) {
    const limiter = new RequestLimiter(config.RATE_LIMIT_PER_MIN);
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0]!;
      if (path.startsWith('/webhooks/') || path.startsWith('/health')) return;
      const wait = limiter.hit(req.ip);
      if (wait > 0) {
        reply.header('Retry-After', String(wait));
        return reply.code(429).send({ error: 'Too many requests. Please wait a moment and try again.' });
      }
    });
  }
}

/** Plain-language warnings about settings that are unsafe or surprising for a real launch. Empty when all is well. */
export function launchWarnings(config: Config): string[] {
  const w: string[] = [];
  if (config.NODE_ENV !== 'production') w.push('NODE_ENV is not "production": session cookies are not marked Secure and strict transport security is off.');
  if (config.NODE_ENV === 'production' && config.WHATSAPP_PROVIDER === 'mock') w.push('WHATSAPP_PROVIDER is "mock": no real WhatsApp messages will be sent or received.');
  if (config.NODE_ENV === 'production' && /@(localhost|127\.0\.0\.1)[:/]/.test(config.DATABASE_URL)) w.push('DATABASE_URL points at this machine. A hosted database is safer and is backed up for you.');
  if (config.NODE_ENV === 'production' && !config.TRUST_PROXY) w.push('TRUST_PROXY is off. If a host or proxy sits in front of this app (Render, Railway, nginx...), set TRUST_PROXY=true, otherwise everyone looks like one visitor to the rate limit and login protection.');
  if (config.RATE_LIMIT_PER_MIN === 0) w.push('RATE_LIMIT_PER_MIN is 0: the request limit is switched off.');
  return w;
}
