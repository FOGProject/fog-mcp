import { randomUUID } from "node:crypto";

export const TTL_MS = 5 * 60 * 1000;

/**
 * Two-phase confirmation for actions that change or destroy data on
 * client machines or in FOG (a deploy wipes a disk). The first call
 * returns a preview and a one-time token; the action runs only when a
 * second call sends the token back with the SAME arguments. A token is
 * used once and expires after five minutes.
 *
 * The check lives in this server, so it holds in a client that skips its
 * own per-tool permission prompt.
 */
export class ConfirmStore {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.pending = new Map();
  }

  _prune() {
    const t = this.now();
    for (const [token, entry] of this.pending) if (entry.expires <= t) this.pending.delete(token);
  }

  /**
   * Issues a token for a signature. `kept` is state the preview saw and
   * the action needs, for example the record's ETag at preview time.
   */
  issue(signature, kept = null) {
    this._prune();
    const token = randomUUID();
    this.pending.set(token, { signature, kept, expires: this.now() + TTL_MS });
    return token;
  }

  /**
   * Puts a consumed entry back, for an action whose outcome is unknown (a
   * network error, a 5xx, or FOG still running the first request). The
   * caller may then retry with the same token, and so the same
   * Idempotency-Key and the same kept state.
   */
  restore(token, entry) {
    this.pending.set(token, { ...entry, expires: this.now() + TTL_MS });
  }

  /**
   * The entry, once, for a live token issued for this exact signature;
   * otherwise null.
   */
  consume(token, signature) {
    this._prune();
    const entry = token ? this.pending.get(token) : undefined;
    if (!entry || entry.signature !== signature) return null;
    this.pending.delete(token);
    return entry;
  }
}

/** A stable signature: object keys sorted, so key order does not matter. */
export function signature(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    }
    return v;
  };
  return JSON.stringify(sort(value));
}
