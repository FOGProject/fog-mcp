import { createHash } from "node:crypto";

/**
 * Keys whose value is a credential. A FOG record can carry one (a host's
 * Active Directory join password, a storage node's FTP password), and a
 * tool result is stored in the model's transcript, where it cannot be
 * taken back. Matched on the key name, case-insensitively, at any depth.
 * Over-matching is the safe direction.
 *
 * This list is the floor. The caller adds every field FOG's OpenAPI
 * document marks x-fog-sensitive (bindPwd, clientSecret, productKey, ...).
 *
 * Not listed on purpose: agentFingerprint and tlsPin (public by
 * construction) and confirm_token (issued by this server, and needed
 * verbatim to finish an action).
 */
const SECRET_KEYS = new Set([
  "adpass", "adpasslegacy",
  "token", "sec_tok", "prev_sec_tok",
  "upass", "uapitoken",
  "snpass", "ftppass", "ftppassword",
  "password", "passwd", "pass", "privkey", "private_key",
  "apikey", "api_key", "secret", "clientsecret", "client_secret",
  "bindpwd", "productkey",
]);

/** Length and a short hash: two values can be told apart, never read. */
function mask(value) {
  const s = String(value);
  const fp = createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);
  return `<redacted ${s.length} chars sha256:${fp}>`;
}

/**
 * FOG's list rows carry display markup for its web grids (mainlink,
 * imageLink, pingstatus). Each has a plain counterpart (name, imagename,
 * pingstatustext), so the markup only costs tokens.
 */
function isMarkup(value) {
  return typeof value === "string" && /^\s*<(a|span|i|div|b|strong|em|small)\b[^>]*>/i.test(value);
}

/**
 * Removes markup fields and masks credential fields, at any depth.
 * Everything under a credential key is masked too, so a wrapper such as
 * an update preview's { from, to } cannot carry a value past the mask.
 */
export function shape(value, extraSecrets = new Set(), secret = false) {
  const isSecret = (k) => SECRET_KEYS.has(k.toLowerCase()) || extraSecrets.has(k.toLowerCase());
  if (Array.isArray(value)) return value.map((v) => shape(v, extraSecrets, secret));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isMarkup(v)) continue;
      out[k] = shape(v, extraSecrets, secret || isSecret(k));
    }
    return out;
  }
  // "" and null stay: they are how a caller tells "not set" from "set".
  if (secret && value !== "" && value != null) return mask(value);
  return value;
}

/** Keeps the named keys of each row, in that order, when present. */
export function pick(rows, keys) {
  return rows.map((row) => {
    const out = {};
    for (const k of keys) if (row && k in row) out[k] = row[k];
    return out;
  });
}
