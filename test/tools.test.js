import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { CALL_MS } from "../src/index.js";
import { keylessDocument, connect, fixture, DROP, HANG, TOKEN } from "./helpers.js";

const HOST = fixture("host").body;
const HOST_PATH = `/hosts/${HOST.id}`;
const GROUP = fixture("group").body;
const TASKS = `${HOST_PATH}/tasks`;
const CANCEL = `${HOST_PATH}/actions/cancel-task`;
const reads = (calls) => calls.every((c) => c.method === "GET");

test("tools are listed with read-only and destructive annotations", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = { read: [], write: [] };
  for (const t of tools) {
    names[t.annotations.readOnlyHint ? "read" : "write"].push(t.name);
    assert.equal(t.annotations.destructiveHint, !t.annotations.readOnlyHint, t.name);
  }
  // The names of 0.1: a client's settings refer to them.
  assert.deepEqual(names.read.sort(), [
    "fog_active_tasks", "fog_count", "fog_find_host", "fog_get", "fog_host_summary", "fog_list", "fog_list_images",
    "fog_resources", "fog_search", "fog_server_info", "fog_storage_status", "fog_task_types",
  ]);
  assert.deepEqual(names.write.sort(), ["fog_cancel_task", "fog_create", "fog_delete", "fog_start_task", "fog_update"]);
});

// Arguments valid for each tool's schema, so the handler runs.
const ARGS = {
  fog_find_host: { query: "x" }, fog_host_summary: { id: 1 },
  fog_start_task: { target: "hosts", id: 1, task_type: 1 }, fog_cancel_task: { target: "hosts", id: 1 },
  fog_list: { resource: "hosts" }, fog_get: { resource: "hosts", id: 1 }, fog_search: { resource: "hosts", term: "x" },
  fog_count: { resource: "hosts" }, fog_create: { resource: "hosts", fields: {} },
  fog_update: { resource: "hosts", id: 1, fields: {} }, fog_delete: { resource: "hosts", id: 1 },
};

test("missing configuration: every tool answers the error, nothing is sent", async () => {
  const { client, call, calls } = await connect({}, { FOG_URL: "", FOG_TOKEN: "" });
  for (const t of (await client.listTools()).tools) {
    const r = await call(t.name, ARGS[t.name]);
    assert.equal(r.isError, true, t.name);
    assert.match(r.text, /FOG_URL is not set/, t.name);
  }
  assert.equal(calls.length, 0);
});

test("a URL the SDK refuses is a configuration error", async () => {
  const { call } = await connect({}, { FOG_URL: "https://user:hunter2@fog.example/fog" });
  const { text } = await call("fog_server_info");
  assert.match(text, /not configured.*must not hold a user, a password/);
  assert.doesNotMatch(text, /hunter2/);
});

test("a server without /api/v2: every tool says what to do", async () => {
  const { client, call } = await connect({ "GET /openapi": fixture("route-404") });
  for (const t of (await client.listTools()).tools) {
    assert.match((await call(t.name, ARGS[t.name])).text, /no \/api\/v2\. If it is FOG 1\.8.*restart fog-mcp/, t.name);
  }
});

test("requests carry the Bearer token and the user agent, and go to /api/v2", async () => {
  const { call, calls } = await connect();
  const r = await call("fog_server_info");
  assert.equal(r.json.version, fixture("server-information").body.version);
  assert.equal(r.json.paging.maxRows, 1000);
  const last = calls.at(-1);
  assert.equal(last.fullPath, "/fog/api/v2/server-information");
  assert.equal(last.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(last.headers["user-agent"], /^fog-mcp\/\S+ fog-sdk-typescript\//);
});

test("a redirect is refused, not followed", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: { status: 302, headers: { location: "/fog/api/v2/hosts" }, body: null } });
  const r = await call("fog_get", { resource: "hosts", id: HOST.id });
  assert.match(r.text, /FogConnectionError: .*302, a redirect/);
  assert.ok(!calls.some((c) => c.path === "/hosts"));
});

test("an error shows its family, code, text and request id", async () => {
  const problem = fixture("host-404");
  const { call } = await connect({ "GET /hosts/9": problem });
  const r = await call("fog_host_summary", { id: 9 });
  assert.equal(r.isError, true);
  assert.ok(r.text.includes(`FogNotFoundError: 404 host.not_found: No such host. FOG-Request-Id: ${problem.headers["fog-request-id"]}`), r.text);
});

test("a 422 names each refused field, and the fields a write takes", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`PATCH ${HOST_PATH}`]: fixture("host-422") });
  const args = { resource: "hosts", id: HOST.id, fields: { imageID: 3, id: 4 } };
  const { json } = await call("fog_update", args);
  const { text } = await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.match(text, /FogValidationError: 422 validation\.failed/);
  assert.match(text, /imageID \(validation\.unknown_field\): There is no such field\..*id \(validation\.invalid\)/);
  assert.match(text, /A write to hosts takes: name, .*imageId/);
  assert.doesNotMatch(text.split("takes:")[1], /createdTime/, "a read-only field is not offered");

  const list = await connect({ "GET /hosts": fixture("hosts-422") });
  assert.match((await list.call("fog_list", { resource: "hosts", fields: ["primac"] })).text, /primac is not one of: id, name, /);
});

test("a 403 of a scoped token names the scope it missed; one without the header does not", async () => {
  const forbidden = fixture("forbidden-403");
  const scoped = await connect({ "GET /tasks": forbidden });
  assert.match((await scoped.call("fog_list", { resource: "tasks" })).text, /FogPermissionError: 403 auth\.forbidden: You do not have permission.*scope does not include task\.view/);
  const { "www-authenticate": _, ...headers } = forbidden.headers;
  const plain = await connect({ "GET /tasks": { ...forbidden, headers } });
  assert.doesNotMatch((await plain.call("fog_list", { resource: "tasks" })).text, /scope/);
});

test("the token is in no output, whatever FOG answers", async () => {
  const echo = { status: 200, headers: {}, body: { ...HOST, description: `was ${TOKEN}` } };
  const refused = fixture("token-401");
  const { call } = await connect({
    [`GET ${HOST_PATH}`]: echo,
    "GET /hosts/9": { ...refused, body: { ...refused.body, detail: `The bearer token ${TOKEN} is not valid.` } },
  });
  const outputs = [
    await call("fog_get", { resource: "hosts", id: HOST.id }),
    await call("fog_get", { resource: "hosts", id: 9 }),
    await call("fog_create", { resource: "hosts", fields: { description: TOKEN } }),
    await call("fog_list", { resource: TOKEN }),
  ];
  assert.match(outputs[0].json.description, /^was \[redacted\]$/);
  assert.match(outputs[1].text, /FogAuthenticationError: 401 auth\.token_invalid/);
  for (const { text } of outputs) assert.ok(!text.includes(TOKEN), text);
});

test("create: a scheduled deploy through the generic tool needs the confirm too", async () => {
  const { call, calls } = await connect();
  const fields = { taskTypeId: 1, hostId: 105, type: "C", minute: "0", hour: "2" };
  const { json } = await call("fog_create", { resource: "scheduled-tasks", fields });
  assert.equal(json.preview.action, "Create a record of scheduled-tasks");
  assert.deepEqual(json.preview.request, { method: "POST", path: "/api/v2/scheduled-tasks", body: fields });
  const other = await call("fog_create", { resource: "scheduled-tasks", fields: { ...fields, hostId: 106 }, confirm_token: json.confirm_token });
  assert.equal(other.isError, true, "a token for other fields is refused");
  assert.ok(reads(calls), "neither call sends a write");
});

test("create: the token creates once, and sends what the preview showed", async () => {
  const { call, calls } = await connect({ "POST /hosts": fixture("host-created") });
  const fields = { name: "lab-pc-01", description: "one" };
  const { json } = await call("fog_create", { resource: "hosts", fields });
  const args = { resource: "hosts", fields, confirm_token: json.confirm_token };
  assert.equal((await call("fog_create", args)).json.created.id, HOST.id);
  assert.equal((await call("fog_create", args)).isError, true);
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, json.preview.request.body);
  assert.equal(posts[0].headers["idempotency-key"], `fog-mcp-${json.confirm_token}`);
});

const ISSUED = [
  ["webhooks", "secret", "webhook-created", { url: "https://198.51.100.7/hook", events: ["host.created"] }],
  ["boot-pins", "pin", "boot-pin-created", { imageId: 1 }],
  ["agent-tokens", "token", "agent-token-created", { name: "fixture", expiresTime: "2030-01-01T00:00:00Z" }],
];

test("create: a one-time secret is announced in the preview and shown once, after the confirm", async () => {
  for (const [resource, field, name, fields] of ISSUED) {
    const created = fixture(name);
    const secret = created.body[field];
    const { call, calls } = await connect({ [`POST /${resource}`]: created });
    assert.ok((await call("fog_resources")).json.resources.includes(resource));
    const args = { resource, fields };
    const { json, text } = await call("fog_create", args);
    assert.match(json.preview.notice, /secret that FOG shows one time/, resource);
    assert.deepEqual(json.preview.request.body, fields);
    assert.ok(!text.includes(secret), resource);
    const confirmed = { ...args, confirm_token: json.confirm_token };
    assert.equal((await call("fog_create", confirmed)).json.created[field], secret);
    const again = await call("fog_create", confirmed);
    assert.match(again.text, /confirm_token is unknown, used/);
    assert.ok(!again.text.includes(secret), resource);
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].headers["idempotency-key"], `fog-mcp-${json.confirm_token}`);
  }
});

test("create: an answer with a secret that cannot be read does not put it in the error", async () => {
  for (const [resource, field, name, fields] of ISSUED) {
    const created = fixture(name);
    const { call } = await connect({ [`POST /${resource}`]: { ...created, text: JSON.stringify(created.body).slice(0, -1) } });
    const { json } = await call("fog_create", { resource, fields });
    const { isError, text } = await call("fog_create", { resource, fields, confirm_token: json.confirm_token });
    assert.equal(isError, true);
    assert.match(text, /not JSON.*outcome is unknown/);
    assert.ok(!text.includes(created.body[field]), resource);
  }
});

test("delete: a boot PIN and an agent token go without If-Match", async () => {
  for (const [resource, , name] of ISSUED.slice(1)) {
    const { id } = fixture(name).body;
    const { call, calls } = await connect({ [`DELETE /${resource}/${id}`]: fixture("deleted-204") });
    const { json } = await call("fog_delete", { resource, id });
    assert.equal(json.preview.guarded, false);
    assert.equal((await call("fog_delete", { resource, id, confirm_token: json.confirm_token })).json.deleted, true);
    assert.equal(calls.at(-1).headers["if-match"], undefined);
  }
});

test("a credential in a write is masked where the document marks it, a plugin's too", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host") });
  for (const [resource, ...names] of [
    ["hosts", "adPass", "adPassLegacy", "productKey"], ["storage-nodes", "pass", "key"], ["users", "password"], ["ext/ldap-servers", "bindPwd"],
  ]) {
    const fields = { name: "x", ...Object.fromEntries(names.map((n) => [n, "hunter2"])) };
    const { json, text } = await call("fog_create", { resource, fields });
    assert.doesNotMatch(text, /hunter2/, resource);
    for (const n of names) assert.match(json.preview.request.body[n], /^<redacted sha256:/, n);
    assert.equal(json.preview.request.body.name, "x");
  }
  const { json, text } = await call("fog_update", { resource: "hosts", id: HOST.id, fields: { productKey: "hunter2" } });
  assert.doesNotMatch(text, /hunter2/);
  assert.match(json.preview.changes.productKey.to, /^<redacted/);
});

test("create: a call that takes no Idempotency-Key is not resent when its answer is lost", async () => {
  const { call, calls } = await connect({ "GET /openapi": keylessDocument, "POST /webhooks": DROP });
  const args = { resource: "webhooks", fields: { name: "fixture" } };
  const { json } = await call("fog_create", args);
  const again = { ...args, confirm_token: json.confirm_token };
  assert.match((await call("fog_create", again)).text, /outcome is unknown.*a new preview is needed/);
  assert.match((await call("fog_create", again)).text, /confirm_token is unknown, used/);
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers["idempotency-key"], undefined, "this FOG refuses the key");
});

test("create: a retry of a lost one-time secret sends the same key, and shows the secret", async () => {
  let attempts = 0;
  const { call, calls } = await connect({ "POST /webhooks": () => (++attempts < 4 ? DROP : fixture("webhook-created")) });
  const args = { resource: "webhooks", fields: { name: "fixture" } };
  const { json } = await call("fog_create", args);
  const again = { ...args, confirm_token: json.confirm_token };
  let r = await call("fog_create", again);
  assert.match(r.text, /outcome is unknown.*retry with the same confirm_token/);
  while (r.isError && attempts < 4) r = await call("fog_create", again);
  assert.equal(r.json.created.secret, fixture("webhook-created").body.secret);
  const keys = new Set(calls.filter((c) => c.method === "POST").map((c) => c.headers["idempotency-key"]));
  assert.deepEqual([...keys], [`fog-mcp-${json.confirm_token}`]);
});

test("update: the preview shows each field's current and new value; the token patches once with If-Match", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`PATCH ${HOST_PATH}`]: fixture("host-updated") });
  const args = { resource: "hosts", id: HOST.id, fields: { description: "two" } };
  const { json } = await call("fog_update", args);
  const { etag } = fixture("host").headers;
  assert.deepEqual(json.preview.changes.description, { from: "one", to: "two" });
  assert.deepEqual(json.preview.request, { method: "PATCH", path: `/api/v2${HOST_PATH}`, body: { description: "two" }, if_match: etag });
  assert.equal(json.preview.guarded, true);
  assert.ok(reads(calls));
  const r = await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.equal(r.json.updated.description, "two");
  assert.equal((await call("fog_update", { ...args, confirm_token: json.confirm_token })).isError, true);
  const patches = calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.equal(patches[0].headers["if-match"], etag);
});

test("update: a change after the preview is a 412 with a clear message", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`PATCH ${HOST_PATH}`]: fixture("host-412") });
  const args = { resource: "hosts", id: HOST.id, fields: { description: "three" } };
  const { json } = await call("fog_update", args);
  const r = await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.match(r.text, /FogPreconditionFailedError: 412 .*not the one the preview showed.*Call again without confirm_token/);
});

/** The host with only these tags: a FOG with the body etag sends both, an older one the header. */
function tagged({ header, body } = {}) {
  const { headers: { etag: _h, ...headers }, body: { etag: _b, ...record }, status } = fixture("host");
  return { status, headers: { ...headers, ...(header && { etag: header }) }, body: { ...record, ...(body && { etag: body }) } };
}

test("update: a record without an ETag says so, and is not resent", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: tagged(), [`PATCH ${HOST_PATH}`]: DROP });
  const args = { resource: "hosts", id: HOST.id, fields: { description: "two" } };
  const { json } = await call("fog_update", args);
  assert.equal(json.preview.guarded, false);
  assert.match(json.preview.warning, /no ETag/);
  assert.match((await call("fog_update", { ...args, confirm_token: json.confirm_token })).text, /a new preview is needed/);
  const patches = calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.equal(patches[0].headers["if-match"], undefined);
});

test("update: a credential is masked in the preview and sent as given", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`PATCH ${HOST_PATH}`]: fixture("host-updated") });
  const args = { resource: "hosts", id: HOST.id, fields: { adPass: "hunter2" } };
  const { json, text } = await call("fog_update", args);
  assert.doesNotMatch(text, /hunter2/);
  assert.match(json.preview.request.body.adPass, /^<redacted sha256:/);
  await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.deepEqual(calls.at(-1).body, { adPass: "hunter2" });
});

test("update: from says in plain text that FOG does not return a credential", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host") });
  const { json } = await call("fog_update", { resource: "hosts", id: HOST.id, fields: { adPass: "hunter2" } });
  assert.equal(json.preview.changes.adPass.from, "(FOG does not return this field)");
  assert.match(json.preview.changes.adPass.to, /^<redacted sha256:/);
});

/**
 * FOG's document with a plugin resource added by hand, /ext/widgets, whose
 * author marked its credentials badly. FOG answers all of them in clear.
 */
const WIDGET = {
  id: 7, name: "w", key: "ordinary-key", tokenCount: 3, keyId: "ordinary-id",
  password: "leak-name", apiKey: "leak-camel", always: "leak-always", nullable: "leak-nullable",
  nested: { label: "shown", inner: { code: "leak-nested", password: "leak-nested-name" } },
  rows: [{ label: "shown", code: "leak-row" }],
  codes: ["leak-item"],
};
const LEAKS = ["leak-name", "leak-camel", "leak-always", "leak-nullable", "leak-nested", "leak-nested-name", "leak-row", "leak-item"];
function widgets() {
  const doc = fixture("openapi");
  const text = { type: "string" };
  const code = { type: "object", properties: { label: text, code: { type: "string", "x-fog-sensitive": "always" }, password: text } };
  doc.body.components.schemas.ExtWidget = { type: "object", properties: {
    id: { type: "integer", readOnly: true }, name: text, key: text, tokenCount: { type: "integer" }, keyId: text,
    password: text, apiKey: text, always: { type: "string", "x-fog-sensitive": "always" },
    nullable: { anyOf: [{ type: "string", format: "password" }, { type: "null" }] },
    nested: { type: "object", properties: { label: text, inner: code } },
    rows: { type: "array", items: code },
    codes: { type: "array", items: { type: "string", format: "password" } },
  } };
  const { paths } = doc.body;
  for (const [path, item] of Object.entries(paths).filter(([p]) => p.startsWith("/ext/subnet-groups"))) {
    paths[path.replace("subnet-groups", "widgets")] = JSON.parse(JSON.stringify(item)
      .replaceAll("ExtSubnetGroup_", "ExtWidget_").replace(/schemas\/ExtSubnetGroup(Create|Patch|Replace)?"/g, 'schemas/ExtWidget"'));
  }
  return {
    "GET /openapi": doc,
    "GET /ext/widgets": { ...fixture("hosts-list"), body: { ...fixture("hosts-list").body, data: [WIDGET] } },
    "GET /ext/widgets/7": { status: 200, headers: { etag: '"1"' }, body: WIDGET },
    "POST /ext/widgets": { status: 201, headers: {}, body: WIDGET },
    "PATCH /ext/widgets/7": { status: 200, headers: {}, body: WIDGET },
  };
}

test("a credential that a plugin marks badly is masked at every depth in every answer; ordinary fields are shown", async () => {
  const { call } = await connect(widgets());
  const resource = "ext/widgets";
  const { id: _, ...fields } = WIDGET;
  const answers = [];
  for (const [tool, args] of [["fog_create", { resource, fields }], ["fog_update", { resource, id: 7, fields }]]) {
    const preview = await call(tool, args);
    const done = await call(tool, { ...args, confirm_token: preview.json.confirm_token });
    answers.push([`${tool} preview`, preview, preview.json.preview.request.body]);
    answers.push([`${tool} answer`, done, done.json.created ?? done.json.updated]);
  }
  const get = await call("fog_get", { resource, id: 7 });
  const list = await call("fog_list", { resource });
  const search = await call("fog_search", { resource, term: "w" });
  answers.push(["fog_get", get, get.json], ["fog_list", list, list.json.rows[0]], ["fog_search", search, search.json.rows[0]]);
  answers.push(["fog_delete preview", await call("fog_delete", { resource, id: 7 }), null]);
  for (const [name, { text }, row] of answers) {
    for (const leak of LEAKS) assert.ok(!text.includes(leak), `${name}: ${leak}`);
    if (!row) continue;
    assert.deepEqual([row.name, row.key, row.keyId, row.tokenCount], ["w", "ordinary-key", "ordinary-id", 3], name);
    assert.equal(row.nested.label, "shown", name);
    assert.equal(row.rows[0].label, "shown", name);
    assert.match(row.rows[0].code, /^<redacted/, name);
  }
});

test("a storage node inside another record is masked by its own marks, or by the marks of all resources", async () => {
  const node = { name: "node", key: "leak-key" };
  const routes = widgets();
  const schema = routes["GET /openapi"].body.components.schemas.ExtWidget;
  schema.properties.node = { $ref: "#/components/schemas/StorageNode" };
  schema.properties.free = { type: "object" };
  schema.properties.plain = { type: "object", properties: { key: { type: "string" } } };
  const row = { ...WIDGET, node, free: { node }, plain: { key: "ordinary-key" }, extra: [node] };
  routes["GET /ext/widgets/7"].body = row;
  routes["PATCH /ext/widgets/7"].body = row;
  routes["POST /ext/widgets"].body = row;
  routes["GET /ext/widgets"].body.data = [row];
  const { call } = await connect({ ...routes, [`GET ${HOST_PATH}`]: { ...fixture("host"), body: { ...HOST, node } } });
  const resource = "ext/widgets";
  const { id: _, ...fields } = row;
  const host = await call("fog_get", { resource: "hosts", id: HOST.id });
  assert.match(host.json.node.key, /^<redacted/);
  const update = await call("fog_update", { resource, id: 7, fields });
  const updated = await call("fog_update", { resource, id: 7, fields, confirm_token: update.json.confirm_token });
  const create = await call("fog_create", { resource, fields });
  const created = await call("fog_create", { resource, fields, confirm_token: create.json.confirm_token });
  const { changes, request } = update.json.preview;
  const side = (name) => Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v[name]]));
  for (const [name, record] of Object.entries({
    get: (await call("fog_get", { resource, id: 7 })).json,
    list: (await call("fog_list", { resource })).json.rows[0],
    search: (await call("fog_search", { resource, term: "w" })).json.rows[0],
    delete: (await call("fog_delete", { resource, id: 7 })).json.preview.record,
    from: side("from"), to: side("to"), body: request.body, updated: updated.json.updated,
    create: create.json.preview.request.body, created: created.json.created,
  })) {
    assert.ok(!JSON.stringify(record).includes("leak-"), name);
    assert.equal(record.node.name, "node", name);
    assert.deepEqual([record.key, record.plain.key], ["ordinary-key", "ordinary-key"], name);
  }
});

test("create: only the secret that FOG shows one time is in clear", async () => {
  // Added by hand: a FOG that repeats a credential of the request, and one that no schema has.
  const doc = fixture("openapi");
  const { schemas } = doc.body.components;
  const mark = { type: "string", format: "password" };
  for (const name of ["WebhookCreate", "BootPinCreate", "AgentTokenCreate", "WebhookIssued", "BootPinIssued", "AgentTokenIssued"]) {
    assert.ok(schemas[name].properties, name);
    schemas[name].properties.sentKey = mark;
  }
  for (const [resource, field] of [["webhooks", "secret"], ["boot-pins", "pin"], ["agent-tokens", "token"]]) {
    const body = { id: 1, name: "x", [field]: "one-time", sentKey: "leak-sent", password: "leak-name" };
    const { call } = await connect({ "GET /openapi": doc, [`POST /${resource}`]: { status: 201, headers: {}, body } });
    const args = { resource, fields: { name: "x", sentKey: "leak-sent" } };
    const { json } = await call("fog_create", args);
    const done = await call("fog_create", { ...args, confirm_token: json.confirm_token });
    assert.equal(done.json.created[field], "one-time", resource);
    assert.match(done.json.created.sentKey, /^<redacted/, resource);
    assert.doesNotMatch(done.text, /leak-/, resource);
  }
});

test("host_summary masks a credential in any part of it", async () => {
  const inventory = fixture("empty-list");
  inventory.body.data = [{ id: 1, hostId: HOST.id, password: "leak-name", extra: [{ apiKey: "leak-camel" }] }];
  const { call } = await connect({
    [`GET ${HOST_PATH}`]: { ...fixture("host"), body: { ...HOST, adPass: "leak-always" } },
    [`GET /images/${HOST.imageId}`]: fixture("image"), [`GET /groups/${GROUP.id}`]: fixture("group"),
    "GET /inventories": inventory, "GET /tasks": fixture("empty-list"),
  });
  const { json, text } = await call("fog_host_summary", { id: HOST.id });
  assert.equal(json.inventory.id, 1);
  assert.doesNotMatch(text, /leak-/);
});

test("an error that repeats a credential of the call masks it", async () => {
  const refused = (value) => {
    const answer = fixture("host-422");
    answer.body.detail = `The value ${value} is refused.`;
    answer.body.errors = [{ field: "x", code: "validation.invalid", message: `${JSON.stringify(value)} is too weak.` }];
    return answer;
  };
  const setting = fixture("setting-secret");
  for (const [routes, resource, id, fields, value] of [
    [{ [`GET ${HOST_PATH}`]: fixture("host"), [`PATCH ${HOST_PATH}`]: refused('hun"ter2') }, "hosts", HOST.id, { adPass: 'hun"ter2' }, 'hun"ter2'],
    [{ [`GET /settings/${setting.body.id}`]: setting, [`PATCH /settings/${setting.body.id}`]: refused("hunter2") }, "settings", setting.body.id, { value: "hunter2" }, "hunter2"],
    [{ ...widgets(), "PATCH /ext/widgets/7": refused("422") }, "ext/widgets", 7, { rows: [{ code: "422" }] }, "The value 422 is"],
  ]) {
    const { call } = await connect(routes);
    const { json } = await call("fog_update", { resource, id, fields });
    const { text } = await call("fog_update", { resource, id, fields, confirm_token: json.confirm_token });
    assert.match(text, /FogValidationError/, resource);
    assert.ok(!text.includes(value) && !text.includes(JSON.stringify(value)), text);
    assert.match(text, /<redacted sha256:/);
  }
});

test("find_host: a MAC goes through mac-address-associations, then the host", async () => {
  const { call, calls } = await connect({ "GET /mac-address-associations": fixture("macs-list"), [`GET ${HOST_PATH}`]: fixture("host") });
  const r = await call("fog_find_host", { query: "02-00-00-00-00-01" });
  assert.equal(r.json.matched, 1);
  assert.equal(r.json.hosts[0].name, "lab-pc-01");
  assert.deepEqual(r.json.hosts[0].macs, HOST.macs);
  assert.equal(calls.find((c) => c.path === "/mac-address-associations").query["filter[mac]"], "02:00:00:00:00:01");
});

test("find_host: an IPv4 filters on ip; anything else is a part of the name", async () => {
  const { call, calls } = await connect({ "GET /hosts": fixture("hosts-list") });
  await call("fog_find_host", { query: "192.0.2.10" });
  assert.equal(calls.at(-1).query["filter[ip]"], "192.0.2.10");
  const r = await call("fog_find_host", { query: "lab" });
  assert.equal(calls.at(-1).query["filter[name][like]"], "*lab*");
  assert.equal(r.json.matched, 1);
});

test("host_summary: names the related records, and one it may not read keeps its id", async () => {
  const { call, calls } = await connect({
    [`GET ${HOST_PATH}`]: fixture("host"),
    [`GET /images/${HOST.imageId}`]: fixture("image"),
    [`GET /groups/${GROUP.id}`]: fixture("forbidden-403"),
    "GET /inventories": fixture("empty-list"),
    "GET /tasks": fixture("tasks-active"),
  });
  const { json } = await call("fog_host_summary", { id: HOST.id });
  assert.deepEqual(json.image, { id: HOST.imageId, name: "win11" });
  assert.deepEqual(json.groups, [{ id: GROUP.id, error: "auth.forbidden" }]);
  assert.equal(json.inventory, null);
  assert.equal(json.task.typeId, 10);
  assert.deepEqual(calls.find((c) => c.path === "/tasks").query, { "filter[hostId]": String(HOST.id), "filter[stateId][lte]": "3", limit: "1" });
});

test("list_images, storage_status, task_types and active_tasks", async () => {
  const tasks = fixture("tasks-active");
  tasks.body.data[0].storageNodeId = fixture("storage-nodes").body.data[0].id;
  const { call } = await connect({
    "GET /images": fixture("images-page"),
    "GET /storage-nodes": fixture("storage-nodes"),
    "GET /storage-groups": fixture("storage-groups"),
    "GET /tasks": tasks,
    "GET /multicast-sessions": fixture("empty-list"),
  });
  const images = (await call("fog_list_images", { limit: 1 })).json;
  assert.equal(images.images[0].name, "win11");
  assert.equal(images.next_cursor, fixture("images-page").body.page.nextCursor);
  const [node] = (await call("fog_storage_status")).json.nodes;
  assert.equal(node.storageGroupName, "default");
  assert.equal(node.activeTasks, 1);
  assert.ok((await call("fog_task_types")).json.taskTypes.some((t) => t.name === "Deploy"));
  const active = (await call("fog_active_tasks")).json;
  assert.equal(active.tasks[0].type, "Hardware Inventory");
  assert.deepEqual(active.multicastSessions, []);
});

test("start_task: first call previews and sends nothing that changes FOG", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host") });
  const r = await call("fog_start_task", { target: "hosts", id: HOST.id, task_type: "deploy" });
  assert.equal(r.json.preview.action, `Queue "Deploy" (task type 1) on hosts ${HOST.id} "lab-pc-01"`);
  assert.deepEqual(r.json.preview.request, { method: "POST", path: `/api/v2${TASKS}`, body: { taskTypeId: 1 } });
  assert.ok(r.json.confirm_token);
  assert.ok(reads(calls));
});

test("start_task: the token queues the task once, with an Idempotency-Key", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${TASKS}`]: fixture("task-started") });
  const args = { target: "host", id: HOST.id, task_type: "10", options: { wol: false } };
  const { json } = await call("fog_start_task", args);
  const done = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(done.json.queued, true);
  assert.equal((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).isError, true, "a used token is refused");
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { taskTypeId: 10, wol: false });
  assert.equal(posts[0].headers["idempotency-key"], `fog-mcp-${json.confirm_token}`);
});

test("start_task: a lost answer keeps the token, and the retry repeats the same request", async () => {
  let lost = true;
  const { call, calls } = await connect({
    [`GET ${HOST_PATH}`]: fixture("host"),
    [`POST ${TASKS}`]: () => (lost ? DROP : fixture("task-started")),
  });
  const args = { target: "hosts", id: HOST.id, task_type: 10, options: { wol: false, debug: false } };
  const { json } = await call("fog_start_task", args);
  const first = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.match(first.text, /FogConnectionError.*outcome is unknown.*retry with the same confirm_token/);
  lost = false;
  const second = await call("fog_start_task", { ...args, options: { debug: false, wol: false }, confirm_token: json.confirm_token });
  assert.equal(second.json.queued, true);
  const posts = calls.filter((c) => c.method === "POST");
  assert.ok(posts.length > 1);
  assert.equal(new Set(posts.map((c) => c.headers["idempotency-key"])).size, 1);
  assert.equal(new Set(posts.map((c) => c.raw)).size, 1, "the same bytes, whatever the order of the arguments");
});

test("start_task: FOG kept a queued task instead of a new one", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${TASKS}`]: fixture("task-kept") });
  const args = { target: "hosts", id: HOST.id, task_type: 10 };
  const { json } = await call("fog_start_task", args);
  const r = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(r.json.queued, false);
  assert.match(r.json.note, /no new task/);
});

test("start_task: a token issued for one target or option does not act on another", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host") });
  const args = { target: "hosts", id: HOST.id, task_type: 1 };
  const { json } = await call("fog_start_task", args);
  for (const other of [{ id: 106 }, { target: "groups" }, { task_type: 2 }, { options: { shutdown: true } }]) {
    const r = await call("fog_start_task", { ...args, ...other, confirm_token: json.confirm_token });
    assert.match(r.text, /confirm_token/);
  }
  assert.ok(reads(calls));
});

test("start_task: an unknown task type name or id, or a target without tasks, is refused before any preview", async () => {
  const { call } = await connect();
  assert.match((await call("fog_start_task", { target: "hosts", id: 1, task_type: "Reformat" })).text, /No task type is named/);
  assert.match((await call("fog_start_task", { target: "hosts", id: 1, task_type: 999 })).text, /No task type has id 999/);
  assert.match((await call("fog_start_task", { target: "images", id: 1, task_type: 1 })).text, /cannot start a task on images\. These resources can: groups, hosts\./);
});

test("start_task: a group preview shows the member count", async () => {
  const { call } = await connect({ [`GET /groups/${GROUP.id}`]: fixture("group") });
  const r = await call("fog_start_task", { target: "groups", id: GROUP.id, task_type: "Wake-Up" });
  assert.equal(r.json.preview.target.hostCount, GROUP.hostIds.length);
});

test("cancel_task: preview, then the cancel action of the resource", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${CANCEL}`]: fixture("canceled-204") });
  const { json } = await call("fog_cancel_task", { target: "hosts", id: HOST.id });
  assert.match(json.preview.effect, /whatever its id is/);
  assert.deepEqual(json.preview.request, { method: "POST", path: `/api/v2${CANCEL}` });
  assert.ok(reads(calls));
  const r = await call("fog_cancel_task", { target: "hosts", id: HOST.id, confirm_token: json.confirm_token });
  assert.equal(r.json.canceled, true);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.match((await call("fog_cancel_task", { target: "images", id: 1 })).text, /cannot cancel on images\. These resources can: groups, hosts, multicast-sessions, tasks\./);
});

test("cancel_task: an unknown outcome needs a new preview; a refusal says why", async () => {
  const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${CANCEL}`]: { status: 500, headers: {}, body: null } });
  const { json } = await call("fog_cancel_task", { target: "hosts", id: HOST.id });
  assert.match((await call("fog_cancel_task", { target: "hosts", id: HOST.id, confirm_token: json.confirm_token })).text, /outcome is unknown.*a new preview is needed/);

  const none = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${CANCEL}`]: fixture("cancel-409") });
  const preview = (await none.call("fog_cancel_task", { target: "hosts", id: HOST.id })).json;
  assert.match((await none.call("fog_cancel_task", { target: "hosts", id: HOST.id, confirm_token: preview.confirm_token })).text, /FogConflictError: 409 .*no active task/);
});

test("delete: preview shows the record; the token deletes it with If-Match", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`DELETE ${HOST_PATH}`]: fixture("deleted-204") });
  const { json } = await call("fog_delete", { resource: "hosts", id: HOST.id });
  assert.equal(json.preview.record.name, "lab-pc-01");
  const r = await call("fog_delete", { resource: "hosts", id: HOST.id, confirm_token: json.confirm_token });
  assert.equal(r.json.deleted, true);
  const deletes = calls.filter((c) => c.method === "DELETE");
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].headers["if-match"], fixture("host").headers.etag);
});

test("update and delete: If-Match is the body etag, or else the ETag header as received", async () => {
  for (const [tool, method, args, done] of [
    ["fog_update", "PATCH", { resource: "hosts", id: HOST.id, fields: { description: "two" } }, "host-updated"],
    ["fog_delete", "DELETE", { resource: "hosts", id: HOST.id }, "deleted-204"],
  ]) {
    for (const [tags, sent] of [
      [{ body: '"body"', header: 'W/"header-gzip"' }, '"body"'],
      [{ header: '"header"' }, '"header"'],
      [{ header: 'W/"header-gzip"' }, 'W/"header-gzip"'],
    ]) {
      const { call, calls } = await connect({
        [`GET ${HOST_PATH}`]: tagged(tags),
        [`${method} ${HOST_PATH}`]: fixture(done),
      });
      const { json } = await call(tool, args);
      assert.equal(json.preview.request.if_match, sent);
      assert.equal((await call(tool, { ...args, confirm_token: json.confirm_token })).isError, false);
      assert.equal(calls.find((c) => c.method === method).headers["if-match"], sent, `${tool} ${sent}`);
    }
  }
});

test("delete: a record changed since the preview is a 412 that says so, and spends the token", async () => {
  const { call, calls } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`DELETE ${HOST_PATH}`]: fixture("host-412") });
  const args = { resource: "hosts", id: HOST.id };
  const { json } = await call("fog_delete", args);
  const again = { ...args, confirm_token: json.confirm_token };
  const r = await call("fog_delete", again);
  assert.equal(r.isError, true);
  assert.match(r.text, /FogPreconditionFailedError: 412 .*not the one the preview showed.*Call again without confirm_token/);
  assert.match((await call("fog_delete", again)).text, /confirm_token is unknown/);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
});

test("generic tools check the resource and operation against FOG's OpenAPI document", async () => {
  const { call, calls } = await connect();
  assert.match((await call("fog_list", { resource: "nosuchthing" })).text, /FOG has no resource "nosuchthing"\. Its resources are: .*hosts/);
  assert.match((await call("fog_create", { resource: "tasks", fields: {} })).text, /FOG does not offer create on tasks\. It offers: GET \/tasks/);
  assert.match((await call("fog_get", { resource: "../users", id: 1 })).text, /FOG has no resource/);
  assert.ok(calls.every((c) => c.path === "/openapi"));
});

test("fog_resources: a plugin resource is listed with its fields and filters", async () => {
  const { call } = await connect();
  assert.ok((await call("fog_resources")).json.resources.includes("ext/subnet-groups"));
  const { json } = await call("fog_resources", { resource: "ext/subnet-groups" });
  assert.ok(json.operations.some((o) => o.startsWith("POST /ext/subnet-groups [subnetgroup.create]")));
  assert.equal(json.fields.groupId, "integer, required to create");
  assert.match(json.filters.name, /like/);
  assert.ok(json.sorts.includes("name"));
});

test("a plugin resource takes the generic tools", async () => {
  const created = fixture("subnetgroup-created");
  const { call, calls } = await connect({ "POST /ext/subnet-groups": created });
  const args = { resource: "ext/subnet-groups", fields: { name: "lab", groupId: 1, subnets: "192.0.2.0/24" } };
  const { json } = await call("fog_create", args);
  assert.equal((await call("fog_create", { ...args, confirm_token: json.confirm_token })).json.created.id, created.body.id);
  assert.equal(calls.at(-1).fullPath, "/fog/api/v2/ext/subnet-groups");
});

test("fog_list sends its query and pages by cursor", async () => {
  const { call, calls } = await connect({ "GET /images": fixture("images-page") });
  const args = { resource: "images", limit: 1, filter: { isEnabled: true, id: { gte: 1 } }, sort: "-id,name", fields: ["name"] };
  const r = await call("fog_list", args);
  assert.equal(r.json.rows.length, 1);
  assert.equal(r.json.total, 2);
  const cursor = fixture("images-page").body.page.nextCursor;
  assert.equal(r.json.next_cursor, cursor);
  assert.deepEqual(calls.at(-1).query, { "filter[isEnabled]": "true", "filter[id][gte]": "1", sort: "-id,name", fields: "name", limit: "1" });
  assert.equal(calls.filter((c) => c.path === "/images").length, 1, "one page for one call");
  await call("fog_list", { ...args, cursor });
  assert.equal(calls.at(-1).query.cursor, cursor);
});

test("fog_list: next_cursor is null on the last page", async () => {
  const { call } = await connect({ "GET /images": fixture("empty-list") });
  assert.equal((await call("fog_list", { resource: "images" })).json.next_cursor, null);
});

test("filter: & = % in a value stay inside that field", async () => {
  const { call, calls } = await connect({ "GET /hosts": fixture("hosts-list") });
  assert.equal((await call("fog_count", { resource: "hosts", filter: { name: "a&b=c", description: "50%+x" } })).json.total, 1);
  assert.deepEqual(calls.at(-1).query, { "filter[name]": "a&b=c", "filter[description]": "50%+x", limit: "1" });
});

test("search: name by default, another text field on request, and the choices when there is no name", async () => {
  const { call, calls } = await connect({ "GET /hosts": fixture("hosts-list"), "GET /inventories": fixture("empty-list") });
  await call("fog_search", { resource: "hosts", term: "lab" });
  assert.equal(calls.at(-1).query["filter[name][like]"], "*lab*");
  await call("fog_search", { resource: "inventories", term: "dell", field: "sysMan" });
  assert.equal(calls.at(-1).query["filter[sysMan][like]"], "*dell*");
  assert.match((await call("fog_search", { resource: "inventories", term: "dell" })).text, /no text field "name".*sysMan/);
});

test("a preview shows every field that is sent, also one that starts with markup", async () => {
  const markup = { ...fixture("host").body, description: "<i>old</i>" };
  const { call, calls } = await connect({ "POST /hosts": fixture("host-created"), [`GET ${HOST_PATH}`]: { ...fixture("host"), body: markup } });
  const args = { resource: "hosts", fields: { name: "lab-pc-01", description: "<b>lab</b>" } };
  const { json } = await call("fog_create", args);
  assert.deepEqual(json.preview.request.body, args.fields);
  await call("fog_create", { ...args, confirm_token: json.confirm_token });
  assert.deepEqual(calls.at(-1).body, json.preview.request.body);

  const update = await call("fog_update", { resource: "hosts", id: HOST.id, fields: { description: "<b>new</b>" } });
  assert.deepEqual(update.json.preview.changes, { description: { from: "<i>old</i>", to: "<b>new</b>" } });
  assert.deepEqual(update.json.preview.request.body, { description: "<b>new</b>" });
  assert.equal((await call("fog_delete", { resource: "hosts", id: HOST.id })).json.preview.record.description, "<i>old</i>");
});

test("get and list return a value that starts with markup", async () => {
  const one = fixture("host");
  const list = fixture("hosts-list");
  one.body.description = list.body.data[0].description = "<b>lab</b>";
  const { call } = await connect({ [`GET ${HOST_PATH}`]: one, "GET /hosts": list });
  assert.equal((await call("fog_get", { resource: "hosts", id: HOST.id })).json.description, "<b>lab</b>");
  assert.equal((await call("fog_list", { resource: "hosts" })).json.rows[0].description, "<b>lab</b>");
});

test("every write preview names the server, and not the token", async () => {
  const { call, url } = await connect({ [`GET ${HOST_PATH}`]: fixture("host") });
  const record = { resource: "hosts", id: HOST.id };
  for (const [name, args] of [
    ["fog_start_task", { target: "hosts", id: HOST.id, task_type: 10 }],
    ["fog_cancel_task", { target: "hosts", id: HOST.id }],
    ["fog_create", { resource: "hosts", fields: { name: "x" } }],
    ["fog_update", { ...record, fields: { name: "x" } }],
    ["fog_delete", record],
  ]) {
    const { json, text } = await call(name, args);
    assert.equal(json.preview.server, url, name);
    assert.ok(!text.includes(TOKEN), name);
  }
});

test("find_host: a MAC whose host is gone is skipped; any other error is not", async () => {
  const macs = fixture("macs-list");
  macs.body.data.push({ ...macs.body.data[0], id: 99, hostId: 999 });
  const routes = { "GET /mac-address-associations": macs, [`GET ${HOST_PATH}`]: fixture("host"), "GET /hosts/999": fixture("host-404") };
  const { json } = await (await connect(routes)).call("fog_find_host", { query: "02:00:00:00:00:01" });
  assert.deepEqual(json.hosts.map((h) => h.id), [HOST.id]);
  const forbidden = await connect({ ...routes, "GET /hosts/999": fixture("forbidden-403") });
  assert.match((await forbidden.call("fog_find_host", { query: "02:00:00:00:00:01" })).text, /FogPermissionError: 403/);
});

test("active_tasks: task types that cannot be read cost only the labels", async () => {
  for (const answer of [fixture("forbidden-403"), { status: 500, headers: {}, body: null }]) {
    const { call } = await connect({ "GET /task-types": answer, "GET /tasks": fixture("tasks-active"), "GET /multicast-sessions": fixture("empty-list") });
    const [task] = (await call("fog_active_tasks")).json.tasks;
    assert.equal(task.typeId, 10);
    assert.equal("type" in task, false);
  }
});

test("filter: * in a plain value is refused, with the operator that takes it", async () => {
  const { call, calls } = await connect({ "GET /hosts": fixture("hosts-list") });
  for (const tool of ["fog_list", "fog_count"]) {
    assert.match((await call(tool, { resource: "hosts", filter: { name: "lab*" } })).text, /\* is not a wildcard in it\. Use \{"name":\{"like":"lab\*"\}\}\./);
    assert.match((await call(tool, { resource: "hosts", filter: { imageId: "1*" } })).text, /imageId has no wildcard test\. Its operators are: gt, /);
  }
  assert.ok(!calls.some((c) => c.path === "/hosts"), "nothing is asked");
  assert.equal((await call("fog_list", { resource: "hosts", filter: { name: { like: "lab*" } } })).isError, false);
  assert.equal(calls.at(-1).query["filter[name][like]"], "lab*");
});

test("filter: a lone * is a value, sent as an equal test", async () => {
  const { call, calls } = await connect({ "GET /scheduled-tasks": fixture("empty-list") });
  assert.equal((await call("fog_list", { resource: "scheduled-tasks", filter: { minute: "*" } })).isError, false);
  assert.equal(calls.at(-1).query["filter[minute]"], "*");
  for (const minute of ["1*", "*1", "1*2"]) {
    assert.match((await call("fog_list", { resource: "scheduled-tasks", filter: { minute } })).text, /\* is not a wildcard/);
  }
});

test("update: a secret setting is masked on both sides of the preview and sent as given; another setting is shown", async () => {
  const secret = fixture("setting-secret");
  const plain = fixture("setting");
  const { call, calls } = await connect({
    [`GET /settings/${secret.body.id}`]: secret,
    [`PATCH /settings/${secret.body.id}`]: secret,
    [`GET /settings/${plain.body.id}`]: plain,
  });
  const args = { resource: "settings", id: secret.body.id, fields: { value: "hunter2" } };
  const { json, text } = await call("fog_update", args);
  assert.doesNotMatch(text, /hunter2/);
  assert.equal(json.preview.changes.value.from, "(stored value is hidden)");
  assert.match(json.preview.changes.value.to, /^<redacted sha256:/);
  assert.match(json.preview.request.body.value, /^<redacted sha256:/);
  await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.deepEqual(calls.at(-1).body, { value: "hunter2" });

  const shown = (await call("fog_update", { ...args, id: plain.body.id, fields: { value: "joiner" } })).json.preview;
  assert.deepEqual(shown.changes.value, { from: "", to: "joiner" });
  assert.equal(shown.request.body.value, "joiner");
});

test("filter: a list of values is refused with what to do instead", async () => {
  const { call, calls } = await connect();
  for (const filter of [{ imageId: [3, 4] }, { imageId: { ne: [3, 4] } }]) {
    const r = await call("fog_list", { resource: "hosts", filter });
    assert.equal(r.isError, true);
    assert.match(r.text, /no filter that matches any value of a list\. Make one call for each value, or use a range/);
  }
  assert.equal(calls.length, 0);
});

test("cancel_task: a scheduled task is refused with the tool that ends it; an image is not", async () => {
  const { call } = await connect();
  for (const target of ["scheduled-tasks", "scheduledtask"]) {
    assert.match((await call("fog_cancel_task", { target, id: 1 })).text, /cannot cancel on scheduled-tasks\..*delete it with fog_delete/);
  }
  assert.doesNotMatch((await call("fog_cancel_task", { target: "images", id: 1 })).text, /fog_delete/);
});

test("a whole call ends before an MCP client gives up on it", { timeout: 10000 }, async () => {
  assert.ok(CALL_MS < DEFAULT_REQUEST_TIMEOUT_MSEC);
  // No answer at all, and an answer that asks for a wait longer than the limit.
  for (const answer of [HANG, { status: 503, headers: { "retry-after": "100" }, body: null }]) {
    const { call } = await connect({ [`GET ${HOST_PATH}`]: fixture("host"), [`POST ${TASKS}`]: answer }, {}, { callMs: 400 });
    const args = { target: "hosts", id: HOST.id, task_type: 10 };
    const { json } = await call("fog_start_task", args);
    const r = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
    assert.match(r.text, /did not finish this call in 0\.4 s.*outcome is unknown.*retry with the same confirm_token/);
  }
});

test("a 429 keeps the confirm_token", async () => {
  let busy = true;
  const { call } = await connect({
    [`GET ${HOST_PATH}`]: fixture("host"),
    [`POST ${TASKS}`]: () => (busy ? { status: 429, headers: { "retry-after": "0" }, body: null } : fixture("task-started")),
  });
  const args = { target: "hosts", id: HOST.id, task_type: 10 };
  const { json } = await call("fog_start_task", args);
  assert.match((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).text, /429.*retry with the same confirm_token/);
  busy = false;
  assert.equal((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).json.queued, true);
});
