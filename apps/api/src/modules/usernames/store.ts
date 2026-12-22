export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/;

export interface UsernameStore {
  get(userId: string): Promise<string | null>;
  /** Returns 'taken' when someone else already uses it. Pass null to clear it. */
  set(userId: string, username: string | null): Promise<'ok' | 'taken'>;
  listAll(): Promise<{ id: string; username: string }[]>;
  /** Active employees who own any of these usernames (lower-case). */
  resolve(usernames: string[]): Promise<{ id: string; username: string }[]>;
}

/** The @handles written in a piece of text ("ask @kiran about this" -> ["kiran"]). Email addresses are not handles. */
export function extractHandles(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(^|[^a-zA-Z0-9._@-])@([a-zA-Z0-9][a-zA-Z0-9._-]{1,29})/g)) {
    out.add(m[2]!.replace(/[._-]+$/, '').toLowerCase());
  }
  return [...out];
}
