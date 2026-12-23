import { createHash } from "node:crypto";

/** A short hash: two values can be told apart, never read. The length is left out: it says something about the value. */
function mask(value) {
  const fp = createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 8);
  return `<redacted sha256:${fp}>`;
}

/** Text of this server in the place of a value. It is never masked. */
export class Note {
  constructor(text) {
    this.text = text;
  }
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
  if (value instanceof Note) return value.text;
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
