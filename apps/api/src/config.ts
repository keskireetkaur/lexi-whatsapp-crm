import { z } from 'zod';

export const DEV_APP_SECRET = 'dev-app-secret-change-me';
export const DEV_VERIFY_TOKEN = 'dev-verify-token-change-me';

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3001),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: z.string().url(),
    WHATSAPP_PROVIDER: z.enum(['mock', 'meta', 'baileys']).default('mock'),
    // Only for WHATSAPP_PROVIDER=baileys (numbers linked by QR code). 64 hex characters; run `npm run gen-key`.
    SESSION_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be exactly 64 hex characters (run: npm run gen-key)').optional(),
    // Where downloaded images, documents and voice notes are kept (QR-linked numbers only).
    MEDIA_DIR: z.string().min(1).default('./data/media'),
    // Only needed when WHATSAPP_PROVIDER=meta. A System User token from Meta (a temporary test token also works for a day).
    WHATSAPP_ACCESS_TOKEN: z.string().min(10).optional(),
    WHATSAPP_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/, 'like v23.0').default('v23.0'),
    // Set to true when a host or proxy sits in front of the app, so the real visitor address is used for limits and login protection.
    TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    // Requests allowed per visitor per minute (webhooks and health checks excluded). 0 switches the limit off.
    RATE_LIMIT_PER_MIN: z.coerce.number().int().min(0).max(100000).default(3000),
    WHATSAPP_APP_SECRET: z.string().min(8).default(DEV_APP_SECRET),
    WHATSAPP_VERIFY_TOKEN: z.string().min(8).default(DEV_VERIFY_TOKEN),
  })
  .superRefine((v, ctx) => {
    if (v.WHATSAPP_PROVIDER === 'baileys' && !v.SESSION_ENCRYPTION_KEY) {
      ctx.addIssue({ code: 'custom', path: ['SESSION_ENCRYPTION_KEY'], message: 'required when WHATSAPP_PROVIDER=baileys (run: npm run gen-key)' });
    }
    if (v.WHATSAPP_PROVIDER === 'meta') {
      if (!v.WHATSAPP_ACCESS_TOKEN) {
        ctx.addIssue({ code: 'custom', path: ['WHATSAPP_ACCESS_TOKEN'], message: 'required when WHATSAPP_PROVIDER=meta' });
      }
      if (v.WHATSAPP_APP_SECRET === DEV_APP_SECRET) {
        ctx.addIssue({ code: 'custom', path: ['WHATSAPP_APP_SECRET'], message: 'set the real Meta App Secret when WHATSAPP_PROVIDER=meta, or real webhooks will be rejected' });
      }
    }
    if (v.NODE_ENV !== 'production') return;
    if (v.WHATSAPP_APP_SECRET === DEV_APP_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['WHATSAPP_APP_SECRET'], message: 'must be set to the real value in production' });
    }
    if (v.WHATSAPP_VERIFY_TOKEN === DEV_VERIFY_TOKEN) {
      ctx.addIssue({ code: 'custom', path: ['WHATSAPP_VERIFY_TOKEN'], message: 'must be set to the real value in production' });
    }
  });

export type Config = z.infer<typeof schema>;

/** Reads and validates environment variables. Fails loudly at startup if anything is wrong. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}
