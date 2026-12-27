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

/**
 * What the document says about the fields of an object, for shape(). schemas
 * are the schemas the object can have. A field that one of them declares is a
 * credential when it is marked there: the key of a storage node is one, and the
 * key of another resource is not. A field that none declares, and every field
 * of an object with no schema, is a credential when the document marks that
 * name anywhere.
 */
class Marks {
  constructor(catalog, schemas) {
    this.catalog = catalog;
    this.schemas = schemas.flatMap((s) => catalog.variants(s));
    this.known = new Map();
  }

  /** The schemas of a field. The case of a name does not matter. */
  declared(name) {
    const same = (key) => key.toLowerCase() === name.toLowerCase();
    return this.schemas.flatMap((s) => Object.entries(s.properties || {}).filter(([key]) => same(key)).map(([, prop]) => prop));
  }

  /** { secret, marks }: whether a field is a credential, and the marks of its value. */
  field(name) {
    if (!this.known.has(name)) {
      const declared = this.declared(name);
      // The schema of every other field of a map.
      const other = declared.length ? [] : this.schemas.map((s) => s.additionalProperties).filter((s) => s && typeof s === "object");
      const secret = [...declared, ...other].some((prop) => this.catalog.isSecret(prop)) ||
        (!declared.length && this.catalog.sensitive.has(name.toLowerCase()));
      this.known.set(name, { secret, marks: new Marks(this.catalog, [...declared, ...other]) });
    }
    return this.known.get(name);
  }

  /** The marks of the items of a list. */
  items() {
    this.ofItems ??= new Marks(this.catalog, this.schemas.map((s) => s.items).filter(Boolean));
    return this.ofItems;
  }
}

/** FOG answers that it has no /api/v2. */
export class NoV2Error extends Error {}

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
      throw new NoV2Error(
        "This FOG server has no /api/v2. If it is FOG 1.8, remove FOG_API=v2 if you set it, and restart fog-mcp: it chooses " +
        "the API when it starts. If it is FOG 1.9, check that FOG_URL is the FOG web root.");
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
    // The names of the fields that hold a credential anywhere, in lower case.
    this.sensitive = new Set();
    this._collect(doc, this.sensitive, (prop) => this.isSecret(prop));
    // An error can repeat a value that was sent. There the value of a setting
    // is masked too, because an error does not say whether it is a secret.
    this.inErrors = new Set(this.sensitive);
    this._collect(doc, this.inErrors, (prop) => prop?.["x-fog-sensitive"] === "masked");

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
          resources.set(name, { name, path: `/${name}`, noun: op.operationId.split("_")[0], operations: [], record: { allOf: [] } });
        }
        const { operations, record } = resources.get(name);
        const body = op.requestBody?.content?.["application/json"]?.schema;
        const answer = this._answer(op);
        // Every schema a record of the resource has: a write declares fields
        // that no answer has.
        if (kind === "list") record.allOf.push(...new Marks(this, [answer]).field("data").marks.items().schemas);
        else if (kind !== "action") record.allOf.push(...[body, answer].filter(Boolean));
        operations.push({
          kind,
          action: tail,
          method: method.toUpperCase(),
          path,
          permission: op["x-fog-permission"] || null,
          summary: op.summary || "",
          description: op.description || "",
          parameters,
          body,
          answer,
          // What a preview and an answer of the operation hold.
          record: kind === "action" ? { allOf: [body, answer].filter(Boolean) } : record,
          // A POST that does not list the header does not take a key.
          keyed: parameters.some((p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key"),
          once: this._shownOnce(op, body, answer),
        });
      }
    }
    this.resources = resources;
  }

  /** What masks a value that has one of these schemas. Without one, the marks of the whole document do. */
  marks(...schemas) {
    return new Marks(this, schemas);
  }

  /** A schema, and each one that it is made of. */
  variants(schema, seen = new Set()) {
    if (!schema || typeof schema !== "object" || seen.has(schema)) return [];
    seen.add(schema);
    if (schema.$ref) return this.variants(this.deref(schema), seen);
    return [schema, ...[schema.allOf, schema.anyOf, schema.oneOf].flatMap((list) => (list || []).flatMap((s) => this.variants(s, seen)))];
  }

  /** Adds the names of the properties that pass a test at any depth of a part of the document. */
  _collect(part, names, test, seen = new Set()) {
    if (!part || typeof part !== "object" || seen.has(part)) return;
    seen.add(part);
    if (part.properties && typeof part.properties === "object") {
      for (const [name, prop] of Object.entries(part.properties)) if (test(prop)) names.add(name.toLowerCase());
    }
    for (const value of Object.values(part)) this._collect(value, names, test, seen);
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
  isSecret(prop, seen = new Set()) {
    if (!prop || typeof prop !== "object") return false;
    // A mark can stand beside a $ref.
    return [prop, ...this.variants(prop, seen)].some((s) =>
      s.format === "password" || s.writeOnly === true ||
      (Boolean(s["x-fog-sensitive"]) && s["x-fog-sensitive"] !== "masked") ||
      (Boolean(s.items) && !seen.has(s.items) && this.isSecret(s.items, seen)));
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
   * The names of the fields that hold a secret FOG shows one time: the answer
   * marks the field as a credential, and the request does not have it. The
   * answer must also declare a Cache-Control header, which FOG does only where
   * an answer must not be stored: a plugin can repeat an old password in any
   * answer.
   */
  _shownOnce(op, body, answer) {
    const kept = this._success(op).some((r) => Object.keys(r.headers || {}).some((name) => name.toLowerCase() === "cache-control"));
    if (!kept) return [];
    const sent = this.marks(body);
    return this.variants(answer).flatMap((s) => Object.entries(s.properties || {}))
      .filter(([name, prop]) => this.isSecret(prop) && !sent.declared(name).length)
      .map(([name]) => name);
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
    // More than one resource can have a noun: /remote-export/hosts is a view of
    // the hosts, with a list only. The name means the one that has each record.
    const same = all.filter((r) => r.noun.toLowerCase() === noun);
    return same.find((r) => r.operations.some((o) => o.kind === "get")) || same[0] ||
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
