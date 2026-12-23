import { createHash } from "node:crypto";

/** Length and a short hash: two values can be told apart, never read. */
function mask(value) {
  const s = String(value);
  const fp = createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);
  return `<redacted ${s.length} chars sha256:${fp}>`;
}

/**
 * Masks credential fields, at any depth. Every other value stays as FOG
 * sent it. A tool result is stored in the model's transcript, where a
 * credential cannot be taken back.
 *
 * secrets holds the names of the fields that FOG's OpenAPI document marks as a
 * credential, in lower case. The case of a name does not matter: ADPass, the
 * version 1 name of adPass, is masked too.
 *
 * Everything under a credential key is masked too, so a wrapper such as
 * an update preview's { from, to } cannot carry a value past the mask.
 * A boolean stays: it is a flag that shares a credential's name
 * (productKey of a registration profile).
 */
export function shape(value, secrets, secret = false) {
  if (Array.isArray(value)) return value.map((v) => shape(v, secrets, secret));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = shape(v, secrets, secret || secrets.has(k.toLowerCase()));
    }
    return out;
  }
  // "" and null stay: they are how a caller tells "not set" from "set".
  if (secret && value !== "" && value != null && typeof value !== "boolean") return mask(value);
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
