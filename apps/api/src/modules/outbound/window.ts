/**
 * WhatsApp's customer service window: free-form replies are only allowed for 24 hours
 * after the customer's LAST message. After that, only a (paid) template message is allowed.
 */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

export function serviceWindow(
  lastInboundAt: Date | null,
  now: Date = new Date(),
): { open: boolean; expiresAt: Date | null } {
  if (!lastInboundAt) return { open: false, expiresAt: null };
  const expiresAt = new Date(lastInboundAt.getTime() + WINDOW_MS);
  return { open: now.getTime() < expiresAt.getTime(), expiresAt };
}
