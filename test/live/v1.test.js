/**
 * The /api/v1 tools against a real FOG, through an MCP client over stdio.
 *
 * Run it on a FOG 1.8, where fog-mcp chooses v1 by itself, and on a FOG 1.9
 * with FOG_API=v1. It CHANGES the server, so it refuses one that is not on
 * this machine. See live.test.js for the scratch FOG it is made for.
 *
 *   FOG_URL=... FOG_TOKEN=... NODE_EXTRA_CA_CERTS=... npm run test:live:v1
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(process.env.FOG_URL).hostname)) throw new Error("FOG_URL is not on this machine.");

const client = new Client({ name: "live-v1", version: "0" });
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const { text } = res.content[0];
  return res.isError ? { error: text } : { ok: JSON.parse(text) };
};
const ok = (r) => {
  assert.equal(r.error, undefined);
  return r.ok;
};
/** Both calls of a confirmed tool. */
async function confirm(name, args) {
  const { preview, confirm_token } = ok(await call(name, args));
  return { preview, done: await call(name, { ...args, confirm_token }) };
}

const run = Date.now().toString(36).slice(-6);
const mac = `02:00:01:${run.replace(/[^0-9a-f]/g, "0").match(/../g).join(":")}`;
let host;

before(() => client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../../src/index.js", import.meta.url))],
  env: { ...process.env },
  stderr: "inherit",
})));
after(() => client.close());

test("v1 is in use", async () => {
  const info = ok(await call("fog_server_info"));
  assert.match(info.url, /\/api\/v1$/);
  assert.ok(info.version);
  assert.ok(ok(await call("fog_resources")).resources.includes("host"));
});

test("v1: create, find and list", async () => {
  const { done } = await confirm("fog_create", { resource: "host", fields: { name: `mcp1-${run}`, macs: [mac], description: "one" } });
  host = ok(done).created.id;
  assert.equal(ok(await call("fog_find_host", { query: mac })).hosts[0].id, host);
  assert.deepEqual(ok(await call("fog_list", { resource: "host", filter: { name: "mcp1-*" }, start: 0 })).rows.map((r) => r.id), [host]);
});

test("v1: update with If-Match, and a stale preview answers 412", async () => {
  const args = { resource: "host", id: host, fields: { description: "two" } };
  const old = { ...args, fields: { description: "stale" } };
  const stale = ok(await call("fog_update", old));
  const { preview, done } = await confirm("fog_update", args);
  assert.equal(preview.guarded, true);
  ok(done);
  assert.match((await call("fog_update", { ...old, confirm_token: stale.confirm_token })).error, /412/);
  assert.equal(ok(await call("fog_get", { resource: "host", id: host })).description, "two");
});

test("v1: start and cancel a task", async () => {
  ok((await confirm("fog_start_task", { target: "host", id: host, task_type: "Hardware Inventory", options: { wol: false } })).done);
  assert.equal(ok(await call("fog_active_tasks")).tasks.filter((t) => t.hostID === host).length, 1);
  assert.equal(ok((await confirm("fog_cancel_task", { target: "host", id: host })).done).canceled, true);
});

test("v1: a stale delete answers 412, a current one deletes", async () => {
  const args = { resource: "host", id: host };
  const stale = ok(await call("fog_delete", args));
  ok((await confirm("fog_update", { ...args, fields: { description: "three" } })).done);
  assert.match((await call("fog_delete", { ...args, confirm_token: stale.confirm_token })).error, /412/);
  const { preview, done } = await confirm("fog_delete", args);
  assert.equal(preview.guarded, true);
  assert.equal(ok(done).deleted, true);
  assert.match((await call("fog_get", args)).error, /404/);
});
