/**
 * Every tool against a real FOG, through an MCP client over stdio.
 *
 * It CHANGES the server, so it refuses one that is not on this machine.
 * It is made for the scratch FOG of FOGProject/fog-sdk:
 *
 *   ci/scratch-fog/up                              (in a fog-sdk checkout)
 *   test/live/seed.php                             (see its header)
 *   FOG_URL=... FOG_TOKEN=... FOG_TOKEN_READONLY=... NODE_EXTRA_CA_CERTS=... npm run test:live
 *
 * FOG_TOKEN has full access. FOG_TOKEN_READONLY has the scopes host.view
 * and image.view only.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { FOG_URL, FOG_TOKEN, FOG_TOKEN_READONLY } = process.env;
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(FOG_URL).hostname)) throw new Error("FOG_URL is not on this machine.");

/** Everything the servers wrote, to search for the tokens at the end. */
const output = [];
const clients = [];

async function connect(token) {
  const client = new Client({ name: "live", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../../src/index.js", import.meta.url))],
    env: { ...process.env, FOG_TOKEN: token },
    stderr: "pipe",
  });
  transport.stderr.on("data", (chunk) => output.push(String(chunk)));
  await client.connect(transport);
  clients.push(client);
  return async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const { text } = res.content[0];
    output.push(text);
    return res.isError ? { error: text } : { ok: JSON.parse(text) };
  };
}

let call;
let readOnly;
const run = Date.now().toString(36).slice(-6);
const mac = `02:00:00:${run.replace(/[^0-9a-f]/g, "0").match(/../g).join(":")}`;
let host;

const ok = (r) => {
  assert.equal(r.error, undefined);
  return r.ok;
};
/** Both calls of a confirmed tool. */
async function confirm(name, args) {
  const { preview, confirm_token } = ok(await call(name, args));
  return { preview, done: await call(name, { ...args, confirm_token }), confirm_token };
}

before(async () => {
  call = await connect(FOG_TOKEN);
  readOnly = await connect(FOG_TOKEN_READONLY);
});
after(() => Promise.all(clients.map((c) => c.close())));

test("server info, storage status and task types", async () => {
  assert.ok(ok(await call("fog_server_info")).version);
  assert.equal(ok(await call("fog_storage_status")).nodes[0].storageGroupName, "default");
  assert.ok(ok(await call("fog_task_types")).taskTypes.some((t) => t.name === "Deploy"));
  assert.ok(Array.isArray(ok(await call("fog_list_images")).images));
});

test("create", async () => {
  const markup = ok(await call("fog_create", { resource: "hosts", fields: { name: "x", description: "<b>lab</b>" } })).preview;
  assert.deepEqual(markup.request.body, { name: "x", description: "<b>lab</b>" });
  const fields = { name: `mcp-${run}`, macs: [mac], description: "one" };
  const { preview, done, confirm_token } = await confirm("fog_create", { resource: "hosts", fields });
  assert.equal(preview.server, FOG_URL);
  assert.deepEqual(preview.request, { method: "POST", path: "/api/v2/hosts", body: fields });
  host = ok(done).created.id;
  assert.match((await call("fog_create", { resource: "hosts", fields, confirm_token })).error, /used/);
  assert.equal(ok(await call("fog_count", { resource: "hosts", filter: { name: fields.name } })).total, 1);
});

test("list, search, get and find", async () => {
  const list = ok(await call("fog_list", { resource: "hosts", filter: { id: { gte: host } }, sort: "-id", fields: ["name"], limit: 1 }));
  assert.deepEqual(list.rows, [{ id: host, name: `mcp-${run}` }]);
  assert.deepEqual(ok(await call("fog_search", { resource: "hosts", term: run })).rows.map((r) => r.id), [host]);
  assert.equal(ok(await call("fog_get", { resource: "hosts", id: host })).description, "one");
  assert.equal(ok(await call("fog_get", { resource: "host", id: host })).id, host, "the version 1 name");
  assert.equal(ok(await call("fog_find_host", { query: mac.toUpperCase().replaceAll(":", "-") })).hosts[0].id, host);
  assert.equal(ok(await call("fog_find_host", { query: run })).hosts[0].id, host);
});

test("a list goes to its second page by cursor", async () => {
  const first = ok(await call("fog_list", { resource: "task-types", limit: 2, fields: ["name"] }));
  const second = ok(await call("fog_list", { resource: "task-types", limit: 2, fields: ["name"], cursor: first.next_cursor }));
  assert.deepEqual([...first.rows, ...second.rows].map((r) => r.id), [1, 2, 3, 4]);
});

test("update, and a stale preview answers 412", async () => {
  const args = { resource: "hosts", id: host, fields: { description: "two" } };
  const stale = ok(await call("fog_update", { ...args, fields: { description: "stale" } }));
  const { preview, done } = await confirm("fog_update", args);
  assert.deepEqual(preview.changes, { description: { from: "one", to: "two" } });
  assert.equal(preview.guarded, true);
  assert.equal(ok(done).updated.description, "two");
  const refused = await call("fog_update", { ...args, fields: { description: "stale" }, confirm_token: stale.confirm_token });
  assert.match(refused.error, /FogPreconditionFailedError: 412 request\.precondition_failed.*not the one the preview showed.*FOG-Request-Id: \w+/);
  assert.equal(ok(await call("fog_get", { resource: "hosts", id: host })).description, "two");
});

test("a write-only field is masked in the preview and never read back", async () => {
  const { preview, done } = await confirm("fog_update", { resource: "hosts", id: host, fields: { adPass: "scratch-value" } });
  assert.match(preview.request.body.adPass, /^<redacted sha256:/);
  assert.equal(preview.changes.adPass.from, "(FOG does not return this field)");
  assert.equal("adPass" in ok(done).updated, false);
});

test("start and cancel a task", async () => {
  const start = { target: "hosts", id: host, task_type: "Hardware Inventory", options: { wol: false } };
  const { preview, done } = await confirm("fog_start_task", start);
  assert.match(preview.action, /"Hardware Inventory" \(task type 10\)/);
  assert.deepEqual(preview.request.body, { taskTypeId: 10, wol: false });
  assert.equal(ok(done).queued, true);
  const task = done.ok.result.tasks[0].id;

  const active = ok(await call("fog_active_tasks")).tasks.filter((t) => t.hostId === host);
  assert.deepEqual(active.map((t) => [t.id, t.type]), [[task, "Hardware Inventory"]]);
  assert.equal(ok(await call("fog_host_summary", { id: host })).task.id, task);
  assert.equal(ok((await confirm("fog_start_task", start)).done).queued, false, "FOG keeps the queued task");

  assert.equal(ok((await confirm("fog_cancel_task", { target: "tasks", id: task })).done).canceled, true);
  assert.equal(ok(await call("fog_host_summary", { id: host })).task, null);
  assert.match((await confirm("fog_cancel_task", { target: "hosts", id: host })).done.error, /FogConflictError: 409 .*no active task/);
});

test("a group: start on all members, then cancel", async () => {
  const group = ok((await confirm("fog_create", { resource: "groups", fields: { name: `mcp-${run}`, hostIds: [host] } })).done).created.id;
  const { preview, done } = await confirm("fog_start_task", { target: "groups", id: group, task_type: 10, options: { wol: false } });
  assert.equal(preview.target.hostCount, 1);
  assert.equal(ok(done).result.tasks.length, 1);
  assert.equal(ok((await confirm("fog_cancel_task", { target: "groups", id: group })).done).canceled, true);
  assert.equal(ok((await confirm("fog_delete", { resource: "groups", id: group })).done).deleted, true);
});

test("a missing permission is a 403 that names the scope", async () => {
  assert.equal((await readOnly("fog_get", { resource: "hosts", id: host })).ok.id, host);
  assert.match((await readOnly("fog_list", { resource: "tasks" })).error, /FogPermissionError: 403 auth\.forbidden.*scope does not include task\.view/);
  const args = { resource: "hosts", fields: { name: "no" } };
  const { confirm_token } = ok(await readOnly("fog_create", args));
  assert.match((await readOnly("fog_create", { ...args, confirm_token })).error, /403 auth\.forbidden.*host\.create/);
  const summary = ok(await readOnly("fog_host_summary", { id: host }));
  assert.deepEqual(summary.task, { error: "auth.forbidden" });
});

test("a wrong resource name, field or value", async () => {
  assert.match((await call("fog_list", { resource: "hostz" })).error, /no resource "hostz".*hosts, /);
  assert.match((await call("fog_count", { resource: "hosts", filter: { name: "mcp-*" } })).error, /Use \{"name":\{"like":"mcp-\*"\}\}/);
  assert.equal(ok(await call("fog_count", { resource: "hosts", filter: { name: { like: `*${run}` } } })).total, 1);
  assert.match((await call("fog_list", { resource: "hosts", fields: ["primac"] })).error, /FogValidationError: 422 validation\.unknown_field/);
  const { done } = await confirm("fog_update", { resource: "hosts", id: host, fields: { imageID: 3, id: 4 } });
  assert.match(done.error, /422.*imageID \(validation\.unknown_field\).*id \(validation\.invalid\).*A write to hosts takes: name, .*imageId/);
  assert.match((await call("fog_get", { resource: "hosts", id: 999999 })).error, /FogNotFoundError: 404 host\.not_found/);
});

test("a plugin resource appears by itself and takes every operation", async () => {
  assert.ok(ok(await call("fog_resources")).resources.includes("ext/subnet-groups"));
  const about = ok(await call("fog_resources", { resource: "ext/subnet-groups" }));
  assert.match(about.fields.name, /required to create/);
  const group = ok((await confirm("fog_create", { resource: "groups", fields: { name: `mcp-plugin-${run}` } })).done).created.id;
  const { done } = await confirm("fog_create", { resource: "ext/subnet-groups", fields: { name: `mcp-${run}`, groupId: group, subnets: "192.0.2.0/24" } });
  const { id } = ok(done).created;
  assert.equal(ok(await call("fog_search", { resource: "subnetgroup", term: run })).rows[0].id, id);
  assert.equal(ok((await confirm("fog_update", { resource: "ext/subnet-groups", id, fields: { subnets: "198.51.100.0/24" } })).done).updated.subnets, "198.51.100.0/24");
  assert.equal(ok((await confirm("fog_delete", { resource: "ext/subnet-groups", id })).done).deleted, true);
});

test("a one-time secret is in one answer only, and its record can be deleted", async () => {
  const image = ok((await confirm("fog_create", {
    resource: "images", fields: { name: `mcp${run}`, path: `mcp${run}`, imageTypeId: 1, imagePartitionTypeId: 1, osId: 9 },
  })).done).created.id;
  const { resources } = ok(await call("fog_resources"));
  assert.ok(resources.includes("agent-enrollments"));
  for (const [resource, field, fields] of [
    ["webhooks", "secret", { name: `mcp-${run}`, url: "https://198.51.100.7/hook", events: ["host.created"] }],
    ["boot-pins", "pin", { imageId: image }],
    ["agent-tokens", "token", { name: `mcp-${run}`, expiresTime: new Date(Date.now() + 86400000).toISOString() }],
  ]) {
    assert.ok(resources.includes(resource), resource);
    const { preview, done, confirm_token } = await confirm("fog_create", { resource, fields });
    assert.match(preview.notice, /secret that FOG shows one time/);
    const { id, [field]: secret } = ok(done).created;
    assert.ok(secret && !secret.startsWith("<redacted"), resource);
    assert.match((await call("fog_create", { resource, fields, confirm_token })).error, /used/);
    if (resource !== "boot-pins") await call("fog_list", { resource });
    const gone = await confirm("fog_delete", { resource, id });
    assert.equal(gone.preview.guarded, resource === "webhooks");
    assert.equal(ok(gone.done).deleted, true);
    assert.equal(output.filter((text) => text.includes(`"${secret}"`)).length, 1, `${resource} shows it once`);
  }
  assert.equal(ok((await confirm("fog_delete", { resource: "images", id: image })).done).deleted, true);
});

test("a wrong token is refused and not repeated", async () => {
  const wrong = `fog_${"0123456789abcdef".repeat(3)}`;
  const { error } = await (await connect(wrong))("fog_count", { resource: "hosts" });
  assert.match(error, /FogAuthenticationError: 401 auth\.token_invalid/);
  assert.equal(output.join("\n").includes(wrong), false);
});

test("the token in an argument does not come back", async () => {
  const { preview } = ok(await call("fog_create", { resource: "hosts", fields: { description: FOG_TOKEN } }));
  assert.equal(preview.request.body.description, "[redacted]");
});

test("delete, and a stale preview answers 412", async () => {
  const stale = ok(await call("fog_delete", { resource: "hosts", id: host }));
  ok((await confirm("fog_update", { resource: "hosts", id: host, fields: { description: "last" } })).done);
  assert.match((await call("fog_delete", { resource: "hosts", id: host, confirm_token: stale.confirm_token })).error, /412 request\.precondition_failed/);
  const { preview, done } = await confirm("fog_delete", { resource: "hosts", id: host });
  assert.equal(preview.record.id, host);
  assert.equal(preview.guarded, true);
  assert.equal(preview.request.if_match, preview.record.etag);
  assert.equal(ok(done).deleted, true);
  assert.match((await call("fog_get", { resource: "hosts", id: host })).error, /404/);
});

test("no token is anywhere in what the servers wrote", () => {
  const all = output.join("\n");
  assert.ok(output.length > 40);
  for (const token of [FOG_TOKEN, FOG_TOKEN_READONLY]) assert.equal(all.includes(token), false);
});
