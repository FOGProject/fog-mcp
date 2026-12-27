/**
 * A fake FOG for the tests: a web server that answers from fixtures.
 *
 * The fixtures in test/fixtures/ are answers of a real FOG, written by
 * scripts/capture-fixtures.js. So the fake answers in the shapes FOG emits,
 * not the shapes this server expects. The requests come from the real SDK
 * over a real connection.
 */
import { createServer as httpServer } from "node:http";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

export const TOKEN = "fog_testtoken";

/** A captured answer: { status, headers, body }. */
export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

/** An answer without its connection. */
export const DROP = Symbol("drop");
/** No answer: the connection stays open. */
export const HANG = Symbol("hang");

/**
 * routes: { "GET /hosts/1": answer | (req) => answer }, where an answer is
 * a fixture, DROP or HANG. A text in it is sent in place of the body. The key is METHOD and path without /fog/api/v2 and
 * without the query. Unrouted requests get FOG's own 404. Every request is
 * recorded.
 */
export async function fakeFog(routes) {
  const prefix = "/fog/api/v2";
  const calls = [];
  const server = httpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://fake");
    const path = decodeURIComponent(url.pathname);
    const call = {
      method: req.method,
      path: path.startsWith(prefix) ? path.slice(prefix.length) : path,
      fullPath: path,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      raw,
      body: raw ? JSON.parse(raw) : undefined,
    };
    calls.push(call);
    let answer = routes[`${call.method} ${call.path}`];
    if (typeof answer === "function") answer = answer(call);
    if (answer === DROP) return res.destroy();
    if (answer === HANG) return;
    const { status, headers, body, text = JSON.stringify(body) } = answer ?? fixture("route-404");
    res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json", ...headers });
    res.end(body === null ? undefined : text);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return { url: `http://127.0.0.1:${server.address().port}/fog`, calls };
}

/** The document of a FOG 1.9 Beta before fogproject#3638, where a new webhook takes no Idempotency-Key. */
export function keylessDocument() {
  const doc = fixture("openapi");
  const { post } = doc.body.paths["/webhooks"];
  const kept = post.parameters.filter((p) => !/idempotency-?key/i.test(p.$ref ?? p.name));
  if (kept.length === post.parameters.length) throw new Error("The fixture has no Idempotency-Key to remove.");
  post.parameters = kept;
  return doc;
}

export const BASE_ROUTES = {
  "GET /openapi": () => fixture("openapi"),
  "GET /server-information": () => fixture("server-information"),
  "GET /task-types": () => fixture("task-types"),
};

/** An MCP client connected in memory to a server that talks to the fake. */
export async function connect(routes = {}, env = {}, options = undefined) {
  const fog = await fakeFog({ ...BASE_ROUTES, ...routes });
  const server = createServer({ FOG_URL: fog.url, FOG_TOKEN: TOKEN, FOG_ALLOW_HTTP: "1", ...env }, options);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
  };
  return { client, call, calls: fog.calls, url: fog.url };
}
