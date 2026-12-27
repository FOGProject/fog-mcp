/**
 * A small client for the FOG REST API, version 1 (/api/v1). fog-mcp uses it
 * for FOG 1.8, which has no /api/v2. It gets fixes only: new work goes to v2.
 *
 * Needs FOG 1.8.0 or later: that release added Bearer tokens, /api/v1,
 * the x-fog-permission annotation in the OpenAPI document, and the
 * single-decode ?filter= parameter (fogproject#2887).
 */

const TIMEOUT_MS = 30000;
// How long a catalog miss waits before it reloads the OpenAPI document,
// so a plugin installed while the server runs is found without a restart.
const CATALOG_RELOAD_MS = 60000;

export class FogError extends Error {
  constructor(status, code, detail, method, path, valid) {
    // A 422 validation.unknown_field answer lists the fields the class
    // declares; naming them lets the caller correct the next request.
    const hint = Array.isArray(valid) && valid.length ? ` Valid fields: ${valid.join(", ")}.` : "";
    super(`FOG ${status}${code ? ` ${code}` : ""} on ${method} ${path}: ${detail}${hint}`);
    // Read by the confirm step: a 4xx means FOG answered and refused,
    // except 409 idempotency.in_progress, which means "still running".
    this.status = status;
    this.code = code;
  }
}

/**
 * Builds the value of ?filter=. FOG reads it as a query string of
 * field=value pairs, ANDed; a comma-separated value matches any part.
 * Each field and value part is encoded here; URLSearchParams then
 * encodes the whole string once more, and FOG decodes once for each.
 */
export function encodeFilter(where) {
  // FOG's flag columns hold 1 and 0; the string "true" compares as 0.
  const text = (p) => (p === true ? "1" : p === false ? "0" : String(p));
  const pairs = [];
  for (const [key, value] of Object.entries(where || {})) {
    if (value === undefined || value === null) continue;
    const parts = Array.isArray(value) ? value : [value];
    pairs.push(`${encodeURIComponent(key)}=${parts.map((p) => encodeURIComponent(text(p))).join(",")}`);
  }
  return pairs.join("&");
}

export class FogClient {
  constructor({ apiBase, token }, fetchImpl = globalThis.fetch) {
    this.apiBase = apiBase;
    this.token = token;
    this.fetch = fetchImpl;
    this._catalog = null;
    this._catalogAt = 0;
  }

  async request(method, path, options = {}) {
    return (await this.requestWithEtag(method, path, options)).data;
  }

  /** Like request(), and also returns the ETag header FOG sent, or null. */
  async requestWithEtag(method, path, { query, body, headers } = {}) {
    const url = new URL(this.apiBase + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const init = {
      method,
      headers: { Accept: "application/json", Authorization: `Bearer ${this.token}`, ...headers },
      // Never follow a redirect: the Authorization header would go with it.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetch(url, init);
    } catch (e) {
      throw new Error(`Cannot reach FOG at ${url.origin} (${method} ${path}): ${e.cause?.message || e.message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new FogError(res.status, "redirect", `FOG redirected to ${res.headers.get("location") || "(no Location)"}; check FOG_URL`, method, path);
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      // FOG answers errors as RFC 9457 problem documents with a stable `code`.
      let detail = (data && (data.detail || data.error)) || (typeof data === "string" && data.slice(0, 300)) || res.statusText;
      // FOG 1.8+ names the permission a scoped token missed (RFC 6750 3.1).
      const scope = /insufficient_scope[^]*?scope="([^"]+)"/.exec(res.headers.get("www-authenticate") || "");
      if (scope) detail += ` The token's scope does not include ${scope[1]}; its owner holds it, so a token with that scope would succeed.`;
      throw new FogError(res.status, data && data.code, detail, method, path, data && data.valid);
    }
    return { data, etag: res.headers.get("etag") };
  }

  /**
   * The resources FOG routes, read from its OpenAPI document:
   * Map<resource, Array<{method, path, permission, summary}>>.
   */
  async catalog({ refresh = false } = {}) {
    if (this._catalog && !refresh) return this._catalog;
    const doc = await this.request("GET", "/system/openapi");
    const map = new Map();
    for (const [path, item] of Object.entries(doc.paths || {})) {
      const resource = path.split("/")[1];
      if (!resource) continue;
      for (const [method, op] of Object.entries(item)) {
        if (!op || typeof op !== "object" || !op.operationId) continue;
        if (!map.has(resource)) map.set(resource, []);
        map.get(resource).push({
          method: method.toUpperCase(),
          path,
          permission: op["x-fog-permission"] || null,
          summary: op.summary || "",
        });
      }
    }
    // The field names FOG marks x-fog-sensitive in any schema: the
    // credentials this server masks, as FOG itself names them.
    this._sensitive = new Set();
    for (const schema of Object.values((doc.components && doc.components.schemas) || {})) {
      for (const [name, prop] of Object.entries(schema.properties || {})) {
        if (prop && prop["x-fog-sensitive"]) this._sensitive.add(name.toLowerCase());
      }
    }
    this._catalog = map;
    this._catalogAt = Date.now();
    return map;
  }

  /**
   * FOG's sensitive field names. Fails closed: without the document this
   * server cannot know which fields to mask, so it returns no data at all.
   */
  async sensitiveNames() {
    try {
      await this.catalog();
    } catch (e) {
      throw new Error(`Cannot read FOG's OpenAPI document, which names the fields to mask, so no data is returned. ${e.message}`);
    }
    return this._sensitive;
  }

  /**
   * The operations FOG routes for one resource, or a plain error. A miss
   * reloads the document at most once a minute, so a plugin installed
   * while the server runs is found without a restart.
   */
  async operations(resource) {
    if (!/^[a-z0-9_-]+$/i.test(resource)) throw new Error(`"${resource}" is not a resource name.`);
    let map = await this.catalog();
    if (!map.has(resource) && Date.now() - this._catalogAt > CATALOG_RELOAD_MS) {
      map = await this.catalog({ refresh: true });
    }
    const ops = map.get(resource);
    if (!ops) throw new Error(`FOG has no resource "${resource}". Call fog_resources to see the list.`);
    return ops;
  }

  /**
   * Returns the operation METHOD <template> for a resource, or throws a
   * plain error that names what FOG does offer. Template example:
   * "/{r}/{id}/cancel".
   */
  async operation(resource, method, template) {
    const ops = await this.operations(resource);
    const want = template.replace("{r}", resource);
    const op = ops.find((o) => o.method === method && o.path.replace(/\{[^}]+\}/g, "{}") === want.replace(/\{[^}]+\}/g, "{}"));
    if (!op) {
      throw new Error(`FOG does not offer ${method} ${want}. Call fog_resources with resource "${resource}" to see its operations.`);
    }
    return op;
  }
}
