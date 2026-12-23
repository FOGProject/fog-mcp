import { createHash } from "node:crypto";

/**
 * Names that always hold a credential, in lower case. This list is a floor
 * under the marks of FOG's OpenAPI document, never the only rule: the marks
 * name more fields, and the list still masks a field that a plugin forgot to
 * mark.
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

const holdsSecret = (name, secrets) => SECRET_KEYS.has(name.toLowerCase()) || secrets.has(name.toLowerCase());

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
 * credential, in lower case. SECRET_KEYS is added to them. The case of a name does not matter: ADPass, the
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
      out[k] = shape(v, secrets, secret || holdsSecret(k, secrets));
    }
    return out;
  }
  // "" and null stay: they are how a caller tells "not set" from "set".
  if (secret && value !== "" && value != null && typeof value !== "boolean") return mask(value);
  return value;
}

/** The values that shape() masks in what a tool was given, for hide(). */
export function secretValues(value, secrets, secret = false) {
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => secretValues(v, secrets, secret || (!Array.isArray(value) && holdsSecret(k, secrets))));
  }
  return secret && value != null && value !== "" && typeof value !== "boolean" ? [String(value)] : [];
}

/** Masks these values in a text, such as an error in which FOG repeats what it refused. */
export function hide(text, values) {
  const forms = new Map(values.flatMap((v) => [[v, v], [JSON.stringify(v).slice(1, -1), v]]));
  let out = text;
  for (const [form, value] of [...forms].sort(([a], [b]) => b.length - a.length)) {
    const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A short value is masked as a whole word only: it is a part of too many others.
    out = out.replace(new RegExp(form.length < 4 ? `(?<![A-Za-z0-9])${literal}(?![A-Za-z0-9])` : literal, "g"), () => mask(value));
  }
  return out;
}

/** Keeps the named keys of each row, in that order, when present. */
export function pick(rows, keys) {
  return rows.map((row) => {
    const out = {};
    for (const k of keys) if (row && k in row) out[k] = row[k];
    return out;
  });
}
