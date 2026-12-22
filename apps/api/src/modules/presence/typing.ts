/**
 * Who is typing a reply in which conversation (FR-11.7). Kept in memory on purpose: it only matters for a few seconds,
 * and there is one server. Each "typing" ping lasts a few seconds, so people who stop typing disappear by themselves.
 */
export class TypingTracker {
  private seen = new Map<string, Map<string, { name: string; until: number }>>();
  constructor(private ttlMs = 8000) {}

  ping(conversationId: string, user: { id: string; name: string }, now = Date.now()): void {
    const m = this.seen.get(conversationId) ?? new Map();
    m.set(user.id, { name: user.name, until: now + this.ttlMs });
    this.seen.set(conversationId, m);
  }

  /** Someone sent their message: they are no longer typing. */
  clear(conversationId: string, userId: string): void {
    this.seen.get(conversationId)?.delete(userId);
  }

  /** The other people currently typing here. */
  others(conversationId: string, meId: string, now = Date.now()): { userId: string; name: string }[] {
    const m = this.seen.get(conversationId);
    if (!m) return [];
    const out: { userId: string; name: string }[] = [];
    for (const [userId, v] of m) {
      if (v.until <= now) m.delete(userId);
      else if (userId !== meId) out.push({ userId, name: v.name });
    }
    if (m.size === 0) this.seen.delete(conversationId);
    return out;
  }
}
