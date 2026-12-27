import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseApi } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { start } from "../src/index.js";
import { DROP, HANG, TOKEN, fakeFog, fixture } from "./helpers.js";
import { fixture as v1Fixture } from "./v1/helpers.js";

const V2 = "GET /server-information";
// fakeFog removes the v2 prefix only.
const V1 = "GET /fog/api/v1/system/info";
const v1Info = { status: 200, headers: {}, body: v1Fixture("system-info") };
const env = (url, more) => ({ FOG_URL: url, FOG_TOKEN: TOKEN, FOG_ALLOW_HTTP: "1", ...more });

async function choice(routes, more) {
  const fog = await fakeFog(routes);
  return { api: await chooseApi(loadConfig(env(fog.url, more)), { probeMs: 300 }), calls: fog.calls };
}

test("api: v2 when FOG has it, also when FOG refuses the token", async () => {
  assert.equal((await choice({ [V2]: fixture("server-information"), [V1]: v1Info })).api, "v2");
  assert.equal((await choice({ [V2]: fixture("token-401"), [V1]: v1Info })).api, "v2");
  assert.equal((await choice({ [V2]: { status: 302, headers: { location: "/" }, body: null }, [V1]: v1Info })).api, "v2");
});

test("api: v1 when FOG has no v2", async () => {
  const { api, calls } = await choice({ [V1]: v1Info });
  assert.equal(api, "v1");
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET"]);
  // Without the token FOG 1.8 answers 401, not 404.
  for (const c of calls) assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
});

test("api: v2 when FOG has neither, or gives no answer, so the first tool call names the cause", async () => {
  assert.equal((await choice({})).api, "v2");
  assert.equal((await choice({ [V2]: DROP, [V1]: v1Info })).api, "v2");
  assert.equal((await choice({ [V2]: HANG, [V1]: v1Info })).api, "v2");
});

test("api: v1 only when FOG itself answers on /api/v1", async () => {
  const answer = (status, body) => ({ [V1]: { status, headers: {}, body } });
  assert.equal((await choice(answer(401, { message: "another product" }))).api, "v2");
  assert.equal((await choice(answer(503, { code: "server.busy" }))).api, "v2");
  assert.equal((await choice(answer(200, "<html>"))).api, "v2");
  assert.equal((await choice(answer(403, { code: "auth.tls_required" }))).api, "v1");
});

test("api: FOG_API decides without a request", async () => {
  for (const api of ["v1", "v2"]) {
    const got = await choice({ [V2]: fixture("server-information"), [V1]: v1Info }, { FOG_API: api });
    assert.deepEqual([got.api, got.calls.length], [api, 0]);
  }
  assert.match(loadConfig(env("https://fog.test/fog", { FOG_API: "v3" })).errors.join(), /FOG_API must be v1 or v2/);
});

test("api: a wrong configuration sends nothing", async () => {
  const { api, calls } = await choice({ [V1]: v1Info }, { FOG_ALLOW_HTTP: "" });
  assert.deepEqual([api, calls.length], ["v2", 0]);
});

test("api: both have the same tools, and the arguments of their own version", async () => {
  const tools = async (routes) => {
    const server = await start(env((await fakeFog(routes)).url));
    return server._registeredTools;
  };
  const v1 = await tools({ [V1]: v1Info });
  const v2 = await tools({ [V2]: fixture("server-information") });
  assert.deepEqual(Object.keys(v1).sort(), Object.keys(v2).sort());
  assert.ok("start" in v1.fog_list.inputSchema.shape && !("cursor" in v1.fog_list.inputSchema.shape));
  assert.ok("cursor" in v2.fog_list.inputSchema.shape && !("start" in v2.fog_list.inputSchema.shape));
});

/** A server started by start(), with a client that counts the changes of the tool list. */
async function started(routes, more) {
  const fog = await fakeFog(routes);
  const server = await start(env(fog.url, more));
  const client = new Client({ name: "test", version: "0" });
  const seen = { changes: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { seen.changes += 1; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
  return { client, call, seen };
}

const V1_ROUTES = {
  [V1]: v1Info,
  "GET /fog/api/v1/system/openapi": { status: 200, headers: {}, body: v1Fixture("openapi") },
};

test("api: a FOG 1.8 that does not answer at the start gets the v1 tools at the first call that reaches it", async () => {
  let up = false;
  const routes = { ...V1_ROUTES, [V2]: () => (up ? undefined : DROP) };
  const { client, call, seen } = await started(routes);
  const listArgs = async () => (await client.listTools()).tools.find((t) => t.name === "fog_list").inputSchema.properties;
  assert.ok("cursor" in await listArgs());
  up = true;
  const texts = await Promise.all([call("fog_server_info"), call("fog_task_types")]);
  for (const text of texts) assert.match(text, /This is FOG 1\.8.*read the tool list again/);
  assert.ok(seen.changes > 0);
  assert.ok("start" in await listArgs());
  assert.equal((await client.listTools()).tools.length, 17);
  assert.match(await call("fog_server_info"), /"url": ".*\/api\/v1"/);
});

test("api: FOG_API=v2 is never changed", async () => {
  const { call } = await started(V1_ROUTES, { FOG_API: "v2" });
  assert.match(await call("fog_server_info"), /no \/api\/v2/);
});

test("v1: the API token is in no answer", async () => {
  const { call } = await started({ ...V1_ROUTES, "GET /fog/api/v1/host/5": { status: 200, headers: {}, body: { id: 5, name: TOKEN } } });
  assert.match(await call("fog_get", { resource: "host", id: 5 }), /"name": "\[redacted\]"/);
  assert.doesNotMatch(await call("fog_list", { resource: TOKEN }), new RegExp(TOKEN));
});
