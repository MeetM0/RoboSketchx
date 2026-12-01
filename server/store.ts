/** Short-lived files the robot fetches after a turn (its reply audio, a drawing's G-code). */

type Entry = { body: Uint8Array; type: string; expires: number };

const LIFETIME_MS = 15 * 60 * 1000;
const entries = new Map<string, Entry>();

function sweep(now: number) {
  for (const [id, entry] of entries) if (entry.expires < now) entries.delete(id);
}

/** Stores a file and returns its id (unguessable, so it can sit in a URL). */
export function put(body: Uint8Array | string, type: string): string {
  const now = Date.now();
  sweep(now);
  const id = crypto.randomUUID();
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  entries.set(id, { body: bytes, type, expires: now + LIFETIME_MS });
  return id;
}

export function get(id: string): Entry | undefined {
  const entry = entries.get(id);
  return entry && entry.expires >= Date.now() ? entry : undefined;
}
