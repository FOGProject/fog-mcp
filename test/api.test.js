import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseApi } from "../src/api.js";
import { loadConfig } from "../src/config.js";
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
});

test("api: v2 when FOG has neither, or gives no answer, so the first tool call names the cause", async () => {
  assert.equal((await choice({})).api, "v2");
  assert.equal((await choice({ [V2]: DROP, [V1]: v1Info })).api, "v2");
  assert.equal((await choice({ [V2]: HANG, [V1]: v1Info })).api, "v2");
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
