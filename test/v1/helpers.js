/**
 * A fake FOG for the tests: a fetch function that answers from fixtures.
 *
 * The fixtures in test/fixtures/ are real responses captured from a FOG
 * 1.9.0-beta server, or built from FOG's own emitter code where the lab
 * could not produce one. test/fixtures/README.md names each source. So the
 * fake answers in the shapes FOG emits, not the shapes this server expects.
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServerV1 } from "../../src/index.js";

export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

export const ENV = { FOG_URL: "https://fog.test/fog", FOG_TOKEN: "fog_testtoken" };

/**
 * routes: { "GET /host/105": body | (req) => body | {status, body} }.
 * The key is METHOD and path without the /fog/api/v1 prefix or query.
 * Unrouted requests answer FOG's 404 problem. Every request is recorded.
 */
export function fakeFog(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^\/fog\/api\/v1/, ""));
    const req = { method: init.method, path, url: u, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined, redirect: init.redirect };
    calls.push(req);
    let answer = routes[`${init.method} ${path}`];
    if (typeof answer === "function") answer = answer(req);
    if (answer === undefined) {
      // A real FOG 404 problem (fixtures/host-404.json), so an unrouted
      // request fails the way FOG fails it.
      answer = { status: 404, body: fixture("host-404") };
    }
    const { status, body, headers = {} } = answer && answer.status ? answer : { status: 200, body: answer };
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  };
  return { fetchImpl, calls };
}

export const BASE_ROUTES = {
  "GET /system/openapi": () => fixture("openapi"),
  "GET /system/info": () => fixture("system-info"),
  "GET /tasktype/names": () => fixture("tasktype-names"),
};

/** An MCP client connected in memory to a server that talks to the fake. */
export async function connect(routes, env = ENV) {
  const fog = fakeFog({ ...BASE_ROUTES, ...routes });
  const server = createServerV1(env, fog.fetchImpl);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
  };
  return { client, call, calls: fog.calls };
}
