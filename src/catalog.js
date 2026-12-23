/**
 * The resources a FOG server has, read from the OpenAPI document it serves
 * at /api/v2/openapi. Nothing here names a resource: a plugin resource
 * (/ext/...) and one that a later FOG adds come from the same document.
 */
import { FogNotFoundError } from "@fogproject/sdk";

// How long a miss waits before it reads the document again, so a plugin
// installed while this server runs is found without a restart.
const RELOAD_MS = 60000;

/**
 * An operation path split at its id: the resource, and what follows the id.
 * "/ext/widgets/{id}/actions/test" gives "ext/widgets" and "actions/test".
 */
function split(path) {
  const [base, tail] = path.slice(1).split("/{id}");
  return { name: base, id: tail !== undefined, tail: (tail || "").replace(/^\//, "") };
}

const KINDS = { "GET": "list", "POST": "create", "GET id": "get", "PATCH id": "patch", "PUT id": "replace", "DELETE id": "delete" };

export class Catalog {
  constructor(fog) {
    this.fog = fog;
    this.resources = null;
    this.readAt = 0;
  }

  /** Reads the document once. Every tool needs it: it names what to mask. */
  async load({ refresh = false, signal } = {}) {
    if (this.resources && !refresh) return;
    let doc;
    try {
      ({ data: doc } = await this.fog.request("GET", "/openapi", { signal }));
    } catch (e) {
      if (!(e instanceof FogNotFoundError)) throw e;
      throw new Error(
        "This FOG server has no /api/v2. This version of fog-mcp needs FOG 1.9 or later; fog-mcp 0.1.x works with FOG 1.8. " +
        "If the server is FOG 1.9, check that FOG_URL is the FOG web root.");
    }
    if (!doc || typeof doc.paths !== "object") {
      throw new Error("The answer of /api/v2/openapi is not an OpenAPI document. Check that FOG_URL is the FOG web root.");
    }
    this._read(doc);
    this.readAt = Date.now();
  }

  _read(doc) {
    this.components = doc.components || {};
    this.maxLimit = doc["x-fog-paging"]?.maxLimit;
    const resources = new Map();
    for (const [path, item] of Object.entries(doc.paths)) {
      const { name, id, tail } = split(path);
      for (const [method, op] of Object.entries(item)) {
        if (!op || typeof op !== "object" || !op.operationId) continue;
        const parameters = (op.parameters || []).map((p) => this.deref(p));
        const kind = tail ? "action" : KINDS[`${method.toUpperCase()}${id ? " id" : ""}`];
        // A path with one GET that takes no cursor is a document of the
        // server (the OpenAPI document itself), not a list of records.
        if (kind === "list" && !parameters.some((p) => p.name === "cursor")) continue;
        if (!resources.has(name)) {
          // The first part of an operationId is the noun of the resource.
          resources.set(name, { name, path: `/${name}`, noun: op.operationId.split("_")[0], operations: [], secrets: new Set() });
        }
        const { secrets } = resources.get(name);
        this._marks([op.requestBody, op.responses], secrets);
        resources.get(name).operations.push({
          secrets,
          kind,
          action: tail,
          method: method.toUpperCase(),
          path,
          permission: op["x-fog-permission"] || null,
          summary: op.summary || "",
          description: op.description || "",
          parameters,
          body: op.requestBody?.content?.["application/json"]?.schema,
          answer: this._answer(op),
          // A POST that does not list the header does not take a key.
          keyed: parameters.some((p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key"),
          secret: this._answersSecret(op),
        });
      }
    }
    this.resources = resources;

    // The fields that hold a credential, in lower case. A result of one resource
    // is masked by the marks of that resource (its secrets): the key of a storage
    // node is a credential, and the key of another resource is not. Any other
    // result is masked by the marks of all of them.
    this.sensitive = new Set();
    this._marks([this.components.schemas, doc.paths], this.sensitive);
    // An error can repeat a value that was sent. There the value of a setting
    // is masked too, because an error does not say whether it is a secret.
    this.inErrors = new Set(this.sensitive);
    this._marks([this.components.schemas, doc.paths], this.inErrors, (prop) => prop?.["x-fog-sensitive"] === "masked");
  }

  /** Adds the names of the properties that pass a test, by default the credentials, at any depth of a part of the document. */
  _marks(part, names, test = (prop) => this._isSecret(prop), seen = new Set()) {
    if (!part || typeof part !== "object" || seen.has(part)) return;
    seen.add(part);
    if (part.$ref) this._marks(this.deref(part), names, test, seen);
    if (part.properties && typeof part.properties === "object") {
      for (const [name, prop] of Object.entries(part.properties)) if (test(prop)) names.add(name.toLowerCase());
    }
    for (const value of Object.values(part)) this._marks(value, names, test, seen);
  }

  /** The object a $ref names, or the value itself. */
  deref(value) {
    let out = value;
    while (out && out.$ref) {
      out = out.$ref.split("/").slice(2).reduce((at, key) => at?.[key], this.components);
    }
    return out || {};
  }

  /**
   * Whether the document says that a property, or the items of a list, hold a
   * credential. "masked" does not say so: only some settings are a secret. See
   * withholds().
   */
  _isSecret(prop, seen = new Set()) {
    if (!prop || typeof prop !== "object" || seen.has(prop)) return false;
    seen.add(prop);
    if (prop.format === "password" || prop.writeOnly === true) return true;
    if (prop["x-fog-sensitive"] && prop["x-fog-sensitive"] !== "masked") return true;
    // An object that is named here has marks on its own properties.
    const parts = [prop.$ref && this.deref(prop), prop.items, ...(prop.anyOf || []), ...(prop.oneOf || []), ...(prop.allOf || [])];
    return parts.some((p) => p && !p.properties && this._isSecret(p, seen));
  }

  /**
   * Whether a record hides this field of a write. A field marked "masked" (the
   * value of a setting) is a secret in some records only. The record does not
   * say so: FOG answers null in place of the value.
   */
  withholds(op, field, record) {
    return this.deref(op.body).properties?.[field]?.["x-fog-sensitive"] === "masked" && record[field] === null;
  }

  _success(op) {
    return Object.entries(op.responses || {}).filter(([status]) => status.startsWith("2")).map(([, r]) => this.deref(r));
  }

  _answer(op) {
    return this._success(op).map((r) => r.content?.["application/json"]?.schema).find(Boolean);
  }

  /**
   * Whether the answer holds a secret that FOG shows one time: it declares a
   * Cache-Control header, which FOG does only on an answer that must not be
   * stored. Such an answer is not masked. A property that is marked as a
   * credential is no such sign: a plugin can repeat its password in any answer.
   */
  _answersSecret(op) {
    return this._success(op).some((r) => Object.keys(r.headers || {}).some((name) => name.toLowerCase() === "cache-control"));
  }

  /**
   * The resource with this name. The name of FOG's version 1 API (host,
   * multicastsession) works too when it is the noun the document gives the
   * resource. Anything else gets the names that do exist.
   */
  async resource(given, options) {
    await this.load(options);
    let found = this._find(given);
    if (!found && Date.now() - this.readAt > RELOAD_MS) {
      await this.load({ ...options, refresh: true });
      found = this._find(given);
    }
    if (!found) throw new Error(`FOG has no resource "${given}". Its resources are: ${this.names().join(", ")}.`);
    return found;
  }

  _find(given) {
    const name = given.trim().replace(/^\/+|\/+$/g, "");
    if (this.resources.has(name)) return this.resources.get(name);
    const noun = name.toLowerCase();
    const all = [...this.resources.values()];
    return all.find((r) => r.noun.toLowerCase() === noun) ||
      // The noun of a plugin resource starts with Ext; version 1 has no prefix.
      all.find((r) => r.name.startsWith("ext/") && r.noun.toLowerCase() === `ext${noun}`);
  }

  names() {
    return [...this.resources.keys()].sort();
  }

  /** The operation of this kind, or an error that names what FOG offers. */
  operation(resource, kind) {
    const op = resource.operations.find((o) => o.kind === kind);
    if (!op) {
      const offered = resource.operations.map((o) => `${o.method} ${o.path}`).join(", ");
      throw new Error(`FOG does not offer ${kind} on ${resource.name}. It offers: ${offered}.`);
    }
    return op;
  }

  /**
   * The action of a resource whose path after the id matches, or an error that
   * names the resources that have one. hint ends that error.
   */
  action(resource, pattern, what, hint = "") {
    const match = (r) => r.operations.find((o) => o.kind === "action" && o.method === "POST" && pattern.test(o.action));
    const op = match(resource);
    if (!op) {
      const names = [...this.resources.values()].filter(match).map((r) => r.name).sort();
      throw new Error(`FOG cannot ${what} on ${resource.name}. These resources can: ${names.join(", ")}.${hint}`);
    }
    return op;
  }

  /** The filter fields of a resource: Map<field, {type, operators}>. */
  filters(resource) {
    const list = resource.operations.find((o) => o.kind === "list");
    const schema = this.deref(list?.parameters.find((p) => p.name === "filter")?.schema);
    const out = new Map();
    for (const [field, ref] of Object.entries(schema.properties || {})) {
      const choices = (this.deref(ref).oneOf || [ref]).map((s) => this.deref(s));
      const operators = choices.find((s) => s.type === "object");
      const plain = choices.find((s) => s !== operators);
      out.set(field, { type: this.typeOf(plain), operators: Object.keys(operators?.properties || {}) });
    }
    return out;
  }

  /** The fields a list can be sorted by. */
  sorts(resource) {
    const list = resource.operations.find((o) => o.kind === "list");
    const schema = this.deref(list?.parameters.find((p) => p.name === "sort")?.schema);
    return (this.deref(schema.items).enum || []).filter((name) => !name.startsWith("-"));
  }

  /** What a schema takes, in a few words: "integer or null", "list of integer". */
  typeOf(schema) {
    const s = this.deref(schema);
    if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
    const choices = s.anyOf || s.oneOf;
    if (choices) return choices.map((c) => this.typeOf(c)).join(" or ");
    if (s.type === "array") return `list of ${this.typeOf(s.items)}`;
    const types = [s.type || "any"].flat().map((t) => (t === "string" && s.format ? s.format : t));
    return types.join(" or ");
  }

  /** The fields of a resource, each with its type and when it can be written. */
  fields(resource) {
    const properties = (kind, part) => {
      const op = resource.operations.find((o) => o.kind === kind);
      return { ...this.deref(op?.[part]), found: Boolean(op) };
    };
    const read = properties("get", "answer");
    const create = properties("create", "body");
    const patch = properties("patch", "body");
    const writes = (schema, name) => Boolean(schema.properties?.[name]) && !schema.properties[name].readOnly;
    const out = {};
    for (const name of Object.keys({ ...read.properties, ...create.properties, ...patch.properties })) {
      const prop = read.properties?.[name] || create.properties?.[name] || patch.properties[name];
      const notes = [this.typeOf(prop)];
      const onCreate = writes(create, name);
      const onPatch = writes(patch, name);
      if (!onCreate && !onPatch) notes.push("read-only");
      else if (create.found && !onPatch) notes.push("create only");
      else if (create.found && !onCreate) notes.push("update only");
      if (create.required?.includes(name)) notes.push("required to create");
      if (read.properties && !read.properties[name]) notes.push("never returned");
      out[name] = notes.join(", ");
    }
    return out;
  }
}
