import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, fixture } from "./helpers.js";

test("tools are listed with read-only and destructive annotations", async () => {
  const { client } = await connect({});
  const { tools } = await client.listTools();
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const name of ["fog_server_info", "fog_find_host", "fog_list", "fog_get", "fog_resources"]) {
    assert.equal(by[name].annotations.readOnlyHint, true, name);
  }
  for (const name of ["fog_start_task", "fog_cancel_task", "fog_delete", "fog_update", "fog_create"]) {
    assert.equal(by[name].annotations.destructiveHint, true, name);
  }
});

test("missing configuration: every tool answers the error, nothing is sent", async () => {
  const { client, call, calls } = await connect({}, {});
  const { tools } = await client.listTools();
  // Arguments valid for each tool's schema, so the handler runs.
  const args = {
    fog_find_host: { query: "x" }, fog_host_summary: { id: 1 },
    fog_start_task: { target: "host", id: 1, task_type: 1 }, fog_cancel_task: { target: "host", id: 1 },
    fog_list: { resource: "host" }, fog_get: { resource: "host", id: 1 }, fog_search: { resource: "host", term: "x" },
    fog_count: { resource: "host" }, fog_create: { resource: "host", fields: {} },
    fog_update: { resource: "host", id: 1, fields: {} }, fog_delete: { resource: "host", id: 1 },
  };
  for (const t of tools) {
    const r = await call(t.name, args[t.name] || {});
    assert.equal(r.isError, true, t.name);
    assert.match(r.text, /FOG_URL is not set/, t.name);
  }
  assert.equal(calls.length, 0);
});

test("requests carry the Bearer token, refuse redirects, and hit /api/v1", async () => {
  const { call, calls } = await connect({});
  const r = await call("fog_server_info");
  assert.equal(r.json.version, fixture("system-info").version);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, "https://fog.test/fog/api/v1/system/info");
  assert.equal(calls[0].headers.Authorization, "Bearer fog_testtoken");
  assert.equal(calls[0].redirect, "manual");
});

test("FOG problem answers become errors with status, code and detail", async () => {
  const { call } = await connect({ "GET /host/9": { status: 404, body: fixture("host-404") } });
  const r = await call("fog_host_summary", { id: 9 });
  assert.equal(r.isError, true);
  assert.match(r.text, /FOG 404 host\.not_found on GET \/host\/9: No such host\./);
});

test("a 422 unknown-field answer names the valid fields", async () => {
  const { call } = await connect({ "GET /host": { status: 422, body: fixture("host-422") } });
  const r = await call("fog_list", { resource: "host", fields: ["primac"] });
  assert.match(r.text, /FOG 422 validation\.unknown_field .* Valid fields: id, name, /);
});

test("a 403 without a scope header says only what FOG said", async () => {
  const { call } = await connect({ "GET /host/105": { status: 403, body: fixture("forbidden-403") } });
  const r = await call("fog_get", { resource: "host", id: 105 });
  assert.match(r.text, /FOG 403 auth\.forbidden on GET \/host\/105: You do not have permission/);
  assert.doesNotMatch(r.text, /scope/);
});

test("a 403 from a scoped token names the scope it missed", async () => {
  const { call } = await connect({
    "GET /host/105": {
      status: 403,
      body: fixture("forbidden-403"),
      // The format of Authorization::sendScopeHeader() in FOG 1.8.0.
      headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="host.view"' },
    },
  });
  const r = await call("fog_get", { resource: "host", id: 105 });
  assert.match(r.text, /scope does not include host\.view/);
});

test("create: a scheduled deploy through the generic tool needs the confirm too", async () => {
  let posted = 0;
  const { call, calls } = await connect({
    "POST /scheduledtask": () => { posted++; return { status: 201, body: { id: 7 } }; },
  });
  const fields = { taskTypeID: 1, hostID: 105, type: "C", minute: "0", hour: "2" };
  const { json } = await call("fog_create", { resource: "scheduledtask", fields });
  assert.equal(json.preview.action, "Create a scheduledtask");
  assert.ok(calls.every((c) => c.method === "GET"), "the preview sends no write");
  const other = await call("fog_create", { resource: "scheduledtask", fields: { ...fields, hostID: 106 }, confirm_token: json.confirm_token });
  assert.equal(other.isError, true, "a token for other fields is refused");
  assert.equal(posted, 0);
});

test("create: the token creates once", async () => {
  let posted = 0;
  const { call } = await connect({ "POST /group": (req) => { posted++; return { status: 201, body: { id: 9, ...req.body } }; } });
  const { json } = await call("fog_create", { resource: "group", fields: { name: "lab" } });
  const r = await call("fog_create", { resource: "group", fields: { name: "lab" }, confirm_token: json.confirm_token });
  assert.equal(r.json.created.id, 9);
  assert.equal((await call("fog_create", { resource: "group", fields: { name: "lab" }, confirm_token: json.confirm_token })).isError, true);
  assert.equal(posted, 1);
});

test("update: the preview shows each field's current and new value; the token patches once", async () => {
  let patched = 0;
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "PATCH /host/105": (req) => { patched++; return { ...fixture("host-105"), ...req.body }; },
  });
  const args = { resource: "host", id: 105, fields: { description: "re-imaged" } };
  const { json } = await call("fog_update", args);
  assert.deepEqual(json.preview.changes.description, { from: fixture("host-105").description, to: "re-imaged" });
  assert.ok(calls.every((c) => c.method === "GET"));
  const r = await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.equal(r.json.updated.description, "re-imaged");
  assert.equal(patched, 1);
});

test("find_host: a MAC goes through macaddressassociation, then the host list", async () => {
  const mac = fixture("mac-list");
  const { call, calls } = await connect({
    "GET /macaddressassociation": mac,
    "GET /host": fixture("host-list"),
  });
  const r = await call("fog_find_host", { query: "08-00-27-E9-FF-13" });
  assert.equal(r.json.matched, 1);
  assert.equal(r.json.hosts[0].name, "telliottwin11");
  assert.equal(r.json.hosts[0].mainlink, undefined);
  const macCall = calls.find((c) => c.path === "/macaddressassociation");
  assert.equal(new URLSearchParams(macCall.url.searchParams.get("filter")).get("mac"), "08:00:27:e9:ff:13");
  const hostCall = calls.find((c) => c.path === "/host");
  assert.equal(new URLSearchParams(hostCall.url.searchParams.get("filter")).get("id"), String(mac.data[0].hostID));
});

test("find_host: an IPv4 filters on ip; a name uses search", async () => {
  const { call, calls } = await connect({
    "GET /host": fixture("host-list"),
    "GET /host/search/win 11": fixture("host-search"),
  });
  await call("fog_find_host", { query: "172.16.100.101" });
  const hostCall = calls.find((c) => c.path === "/host");
  assert.equal(new URLSearchParams(hostCall.url.searchParams.get("filter")).get("ip"), "172.16.100.101");
  const r = await call("fog_find_host", { query: "win 11" });
  assert.ok(calls.some((c) => c.path === "/host/search/win 11"));
  assert.equal(r.json.matched, 1);
});

test("start_task: first call previews and sends nothing that changes FOG", async () => {
  const { call, calls } = await connect({ "GET /host/105": fixture("host-105") });
  const r = await call("fog_start_task", { target: "host", id: 105, task_type: "deploy" });
  assert.match(r.json.preview.action, /"Deploy" \(task type 1\) on host 105 "telliottwin11"/);
  assert.ok(r.json.confirm_token);
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("start_task: the token queues the task once, with an Idempotency-Key", async () => {
  let posted = 0;
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "POST /host/105/task": () => { posted++; return { status: 201, body: { tasks: [{ id: 600, url: "/fog/api/v1/task/600" }] } }; },
  });
  const args = { target: "host", id: 105, task_type: 10, options: { wol: true } };
  const { json } = await call("fog_start_task", args);
  const done = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(done.json.queued, true);
  const post = calls.find((c) => c.method === "POST");
  assert.deepEqual(post.body, { taskTypeID: 10, wol: true });
  assert.equal(post.headers["Idempotency-Key"], `fog-mcp-${json.confirm_token}`);

  const again = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(again.isError, true, "a used token is refused");
  assert.equal(posted, 1);
});

test("start_task: a token issued for one target does not act on another", async () => {
  const { call, calls } = await connect({ "GET /host/105": fixture("host-105") });
  const { json } = await call("fog_start_task", { target: "host", id: 105, task_type: 1 });
  const r = await call("fog_start_task", { target: "host", id: 106, task_type: 1, confirm_token: json.confirm_token });
  assert.equal(r.isError, true);
  assert.match(r.text, /confirm_token/);
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("start_task: an unknown task type name or id is refused before any preview", async () => {
  const { call } = await connect({});
  assert.match((await call("fog_start_task", { target: "host", id: 1, task_type: "Reformat" })).text, /No task type is named/);
  assert.match((await call("fog_start_task", { target: "host", id: 1, task_type: 999 })).text, /No task type has id 999/);
});

test("start_task: a group preview shows the member count", async () => {
  const { call } = await connect({ "GET /group/2": fixture("group-2") });
  const r = await call("fog_start_task", { target: "group", id: 2, task_type: "Wake-Up" });
  assert.equal(r.json.preview.target.hostcount, fixture("group-2").hostcount);
});

test("cancel_task: preview, then DELETE /{r}/{id}/cancel", async () => {
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "DELETE /host/105/cancel": { status: 200, body: null },
  });
  const { json } = await call("fog_cancel_task", { target: "host", id: 105 });
  assert.ok(calls.every((c) => c.method === "GET"));
  const r = await call("fog_cancel_task", { target: "host", id: 105, confirm_token: json.confirm_token });
  assert.equal(r.json.canceled, true);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/host/105/cancel"));
});

test("delete: preview shows the record; the token deletes", async () => {
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "DELETE /host/105": { status: 200, body: null },
  });
  const { json } = await call("fog_delete", { resource: "host", id: 105 });
  assert.equal(json.preview.record.name, "telliottwin11");
  const r = await call("fog_delete", { resource: "host", id: 105, confirm_token: json.confirm_token });
  assert.equal(r.json.deleted, true);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
});

test("generic tools check the resource and operation against FOG's OpenAPI document", async () => {
  const { call, calls } = await connect({});
  const unknown = await call("fog_list", { resource: "nosuchthing" });
  assert.match(unknown.text, /FOG has no resource "nosuchthing"/);
  // task has no POST /task in the captured document.
  const noOp = await call("fog_create", { resource: "task", fields: {} });
  assert.match(noOp.text, /FOG does not offer POST \/task/);
  const bad = await call("fog_get", { resource: "../user", id: 1 });
  assert.match(bad.text, /is not a resource name/);
  assert.ok(calls.every((c) => c.path === "/system/openapi"));
});

test("fog_list pages by offset and returns next_start", async () => {
  const { call, calls } = await connect({ "GET /image": fixture("image-page") });
  const r = await call("fog_list", { resource: "image", limit: 2, filter: { isEnabled: true }, sort: "-id", fields: ["name"] });
  assert.equal(r.json.rows.length, 2);
  assert.equal(r.json.next_start, 2);
  const q = calls.at(-1).url.searchParams;
  assert.equal(q.get("start"), "0");
  assert.equal(q.get("length"), "2");
  assert.equal(q.get("sort"), "-id");
  assert.equal(q.get("cursor"), null, "no keyset cursor: it refuses some sorts");
  await call("fog_list", { resource: "image", start: 2 });
  assert.equal(calls.at(-1).url.searchParams.get("start"), "2");
});

test("fog_list: next_start is null on the last page", async () => {
  const last = { ...fixture("image-page"), links: { next: null, prev: null } };
  const { call } = await connect({ "GET /image": last });
  assert.equal((await call("fog_list", { resource: "image" })).json.next_start, null);
});

test("output masks the fields FOG marks x-fog-sensitive, by FOG's own document", async () => {
  // Added by hand: FOG withholds the storage node key from real answers.
  const node = { ...fixture("storagenode-3"), key: "node-secret-key" };
  const { call } = await connect({ "GET /storagenode/3": node });
  const r = await call("fog_get", { resource: "storagenode", id: 3 });
  assert.match(r.json.key, /^<redacted 15 chars/);
  assert.equal(r.json.name, node.name);
});

test("update: a credential in the preview's from/to is masked", async () => {
  const { call } = await connect({ "GET /storagenode/3": { ...fixture("storagenode-3"), pass: "old-ftp-pass" } });
  const r = await call("fog_update", { resource: "storagenode", id: 3, fields: { pass: "new-ftp-pass" } });
  assert.match(r.json.preview.changes.pass.from, /^<redacted/);
  assert.match(r.json.preview.changes.pass.to, /^<redacted/);
  assert.ok(!r.text.includes("ftp-pass"));
});

test("confirm: a network failure keeps the token, and the retry sends the same Idempotency-Key", async () => {
  let attempt = 0;
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "POST /host/105/task": () => {
      attempt++;
      if (attempt === 1) throw new TypeError("fetch failed");
      return { status: 201, body: { tasks: [{ id: 600, url: "/fog/api/v1/task/600" }] } };
    },
  });
  const args = { target: "host", id: 105, task_type: 10 };
  const { json } = await call("fog_start_task", args);
  const first = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(first.isError, true);
  assert.match(first.text, /retry with the same confirm_token/);
  const second = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(second.json.queued, true);
  const keys = calls.filter((c) => c.method === "POST").map((c) => c.headers["Idempotency-Key"]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test("confirm: 409 idempotency.in_progress keeps the token; the retry gets the first task", async () => {
  // Body and Retry-After: Idempotency::begin() in FOG 1.8.1 (src/Router/Idempotency.php:186).
  const inProgress = {
    status: 409,
    body: { error: "A request with this Idempotency-Key is still running.", code: "idempotency.in_progress" },
    headers: { "Retry-After": "1" },
  };
  const answers = [new TypeError("fetch failed"), inProgress, { status: 201, body: { tasks: [{ id: 600, url: "/fog/api/v1/task/600" }] } }];
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "POST /host/105/task": () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  const args = { target: "host", id: 105, task_type: 1 };
  const { json } = await call("fog_start_task", args);
  assert.match((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).text, /outcome is unknown/);
  assert.match((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).text, /idempotency\.in_progress.*outcome is unknown/);
  const done = await call("fog_start_task", { ...args, confirm_token: json.confirm_token });
  assert.equal(done.json.queued, true);
  const keys = new Set(calls.filter((c) => c.method === "POST").map((c) => c.headers["Idempotency-Key"]));
  assert.equal(keys.size, 1, "every attempt sent the same key");
});

test("update: the PATCH carries the ETag the preview saw, also on a retry", async () => {
  let attempt = 0;
  const etag = '"4a53672787d55c395535bdc5a7644602"';
  const { call, calls } = await connect({
    "GET /host/105": { status: 200, body: fixture("host-105"), headers: { ETag: etag } },
    "PATCH /host/105": (req) => {
      attempt++;
      if (attempt === 1) throw new TypeError("fetch failed");
      return { ...fixture("host-105"), ...req.body };
    },
  });
  const args = { resource: "host", id: 105, fields: { description: "x" } };
  const { json } = await call("fog_update", args);
  await call("fog_update", { ...args, confirm_token: json.confirm_token });
  await call("fog_update", { ...args, confirm_token: json.confirm_token });
  const patches = calls.filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.ok(patches.every((p) => p.headers["If-Match"] === etag));
  // A gzipped answer carries a weak W/ tag that FOG's If-Match never matches.
  const read = calls.find((c) => c.method === "GET" && c.path === "/host/105");
  assert.equal(read.headers["Accept-Encoding"], "identity");
});

/** Both tools that send If-Match: [tool, method, arguments]. */
const GUARDED = [
  ["fog_update", "PATCH", { resource: "host", id: 105, fields: { description: "x" } }],
  ["fog_delete", "DELETE", { resource: "host", id: 105 }],
];

test("update and delete: If-Match is the body etag, or else the ETag header as received", async () => {
  for (const [tool, method, args] of GUARDED) {
    for (const [body, header, sent] of [
      [{ etag: '"body"' }, 'W/"header-gzip"', '"body"'],
      [{}, '"header"', '"header"'],
      [{}, 'W/"header-gzip"', 'W/"header-gzip"'],
    ]) {
      const { call, calls } = await connect({
        "GET /host/105": { status: 200, body: { ...fixture("host-105"), ...body }, headers: { ETag: header } },
        [`${method} /host/105`]: { status: 200, body: {} },
      });
      const { json } = await call(tool, args);
      assert.equal(json.preview.guarded, true);
      assert.equal((await call(tool, { ...args, confirm_token: json.confirm_token })).isError, false);
      assert.equal(calls.find((c) => c.method === method).headers["If-Match"], sent, `${tool} ${header}`);
    }
  }
});

test("delete: a record changed since the preview is a 412 that says so, and spends the token", async () => {
  const { call, calls } = await connect({
    "GET /host/105": { status: 200, body: fixture("host-105"), headers: { ETag: '"a"' } },
    // Body: Route::_requirePrecondition() in FOG 1.8.1 (Route.php:10997).
    "DELETE /host/105": { status: 412, body: { error: "The object changed since you read it. Read it again and retry the change.", code: "request.precondition_failed" } },
  });
  const args = { resource: "host", id: 105 };
  const { json } = await call("fog_delete", args);
  const again = { ...args, confirm_token: json.confirm_token };
  const r = await call("fog_delete", again);
  assert.equal(r.isError, true);
  assert.match(r.text, /FOG 412 request\.precondition_failed.*not the one the preview showed.*Call again without confirm_token/);
  assert.match((await call("fog_delete", again)).text, /confirm_token is unknown/);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
});

test("delete: with no ETag the preview warns, and no If-Match is sent", async () => {
  const { call, calls } = await connect({ "GET /host/105": fixture("host-105"), "DELETE /host/105": { status: 200, body: {} } });
  const args = { resource: "host", id: 105 };
  const { json } = await call("fog_delete", args);
  assert.equal(json.preview.guarded, false);
  assert.match(json.preview.warning, /not tied to this preview/);
  await call("fog_delete", { ...args, confirm_token: json.confirm_token });
  assert.equal(calls.find((c) => c.method === "DELETE").headers["If-Match"], undefined);
});

test("update: FOG's 412 for a record changed since the preview spends the token", async () => {
  const { call } = await connect({
    "GET /host/105": { status: 200, body: fixture("host-105"), headers: { ETag: '"a"' } },
    // Body: Route::_requirePrecondition() in FOG 1.8.1 (Route.php:10997).
    "PATCH /host/105": { status: 412, body: { error: "The object changed since you read it. Read it again and retry the change.", code: "request.precondition_failed" } },
  });
  const args = { resource: "host", id: 105, fields: { description: "x" } };
  const { json } = await call("fog_update", args);
  assert.match((await call("fog_update", { ...args, confirm_token: json.confirm_token })).text, /FOG 412 request\.precondition_failed/);
  assert.match((await call("fog_update", { ...args, confirm_token: json.confirm_token })).text, /confirm_token is unknown/);
});

test("update: with no ETag the preview warns, and an unknown outcome spends the token", async () => {
  let attempts = 0;
  const { call, calls } = await connect({
    "GET /host/105": fixture("host-105"),
    "PATCH /host/105": () => { attempts++; throw new TypeError("fetch failed"); },
  });
  const args = { resource: "host", id: 105, fields: { description: "x" } };
  const { json } = await call("fog_update", args);
  assert.equal(json.preview.guarded, false);
  assert.match(json.preview.warning, /would be overwritten/);
  const first = await call("fog_update", { ...args, confirm_token: json.confirm_token });
  assert.match(first.text, /a new preview is needed/);
  assert.match((await call("fog_update", { ...args, confirm_token: json.confirm_token })).text, /confirm_token is unknown/);
  assert.equal(attempts, 1, "an unguarded PATCH is never resent");
  assert.ok(calls.filter((c) => c.method === "PATCH").every((c) => c.headers["If-Match"] === undefined));
});

test("cancel: an unknown outcome spends the token, because a resend could cancel a new task", async () => {
  let attempts = 0;
  const { call } = await connect({
    "GET /host/105": fixture("host-105"),
    "DELETE /host/105/cancel": () => { attempts++; throw new TypeError("fetch failed"); },
  });
  const { json } = await call("fog_cancel_task", { target: "host", id: 105 });
  assert.match((await call("fog_cancel_task", { target: "host", id: 105, confirm_token: json.confirm_token })).text, /a new preview is needed/);
  assert.match((await call("fog_cancel_task", { target: "host", id: 105, confirm_token: json.confirm_token })).text, /confirm_token is unknown/);
  assert.equal(attempts, 1);
});

test("create: a retry with fields in another order sends the same body bytes", async () => {
  // FOG compares a repeated Idempotency-Key against the raw body; other
  // bytes answer 422 idempotency.key_reused.
  const bodies = [];
  const { call } = await connect({
    "POST /scheduledtask": (req) => {
      bodies.push(JSON.stringify(req.body));
      if (bodies.length === 1) throw new TypeError("fetch failed");
      return { status: 201, body: { id: 7 } };
    },
  });
  const fields = { taskTypeID: 1, hostID: 105, minute: "0", hour: "2" };
  const reordered = { hour: "2", minute: "0", hostID: 105, taskTypeID: 1 };
  const { json } = await call("fog_create", { resource: "scheduledtask", fields });
  await call("fog_create", { resource: "scheduledtask", fields, confirm_token: json.confirm_token });
  await call("fog_create", { resource: "scheduledtask", fields: reordered, confirm_token: json.confirm_token });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test("start_task: a numeric string task type is read as the id", async () => {
  const { call } = await connect({ "GET /host/105": fixture("host-105") });
  const r = await call("fog_start_task", { target: "host", id: 105, task_type: "10" });
  assert.match(r.json.preview.action, /\(task type 10\)/);
});

test("confirm: a 4xx refusal spends the token", async () => {
  const { call } = await connect({
    "GET /host/105": fixture("host-105"),
    "POST /host/105/task": { status: 403, body: fixture("forbidden-403") },
  });
  const args = { target: "host", id: 105, task_type: 10 };
  const { json } = await call("fog_start_task", args);
  assert.match((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).text, /FOG 403/);
  assert.match((await call("fog_start_task", { ...args, confirm_token: json.confirm_token })).text, /confirm_token is unknown/);
});

test("start_task: a numeric task type works without task.view; a name then says to use the id", async () => {
  const { call } = await connect({
    "GET /tasktype/names": { status: 403, body: fixture("forbidden-403") },
    "GET /host/105": fixture("host-105"),
  });
  const ok = await call("fog_start_task", { target: "host", id: 105, task_type: 10 });
  assert.match(ok.json.preview.action, /^Queue task type 10 on host 105/);
  const byName = await call("fog_start_task", { target: "host", id: 105, task_type: "Deploy" });
  assert.match(byName.text, /Pass the numeric task type id/);
});

test("output fails closed when FOG's OpenAPI document cannot be read", async () => {
  const { call } = await connect({
    "GET /system/openapi": { status: 500, body: fixture("host-404") },
  });
  const r = await call("fog_server_info");
  assert.equal(r.isError, true);
  assert.match(r.text, /names the fields to mask, so no data is returned/);
});

test("a resource name with a hyphen is accepted", async () => {
  const { call } = await connect({});
  // agent-peer-approval is a real FOG resource; the fixture document lacks it.
  const r = await call("fog_resources", { resource: "agent-peer-approval" });
  assert.match(r.text, /FOG has no resource "agent-peer-approval"/);
  assert.doesNotMatch(r.text, /is not a resource name/);
});

test("active_tasks still answers when the task type names are refused", async () => {
  const tasks = fixture("task-current");
  const { call } = await connect({
    "GET /tasktype/names": { status: 403, body: fixture("forbidden-403") },
    "GET /task/current": tasks,
    "GET /multicastsession/current": fixture("multicastsession-current"),
  });
  const r = await call("fog_active_tasks");
  assert.equal(r.json.tasks[0].typeID, tasks.data[0].typeID);
  assert.equal(r.json.tasks[0].type, undefined);
});

test("fog_resources lists resources and one resource's operations with permissions", async () => {
  const { call } = await connect({});
  const all = await call("fog_resources");
  assert.ok(all.json.resources.includes("host"));
  const host = await call("fog_resources", { resource: "host" });
  assert.ok(host.json.operations.some((o) => o.startsWith("POST /host/{id}/task [host.task]")));
});

test("active_tasks names the task type", async () => {
  const tasks = fixture("task-current");
  const { call } = await connect({
    "GET /task/current": tasks,
    "GET /multicastsession/current": fixture("multicastsession-current"),
  });
  const r = await call("fog_active_tasks");
  assert.equal(r.json.tasks[0].type, "Hardware Inventory");
  assert.equal(r.json.tasks[0].hostID, tasks.data[0].hostID);
});
