import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { Catalog } from "../src/catalog.js";
import { shape } from "../src/shape.js";
import { ConfirmStore, signature, TTL_MS } from "../src/confirm.js";
import { ifMatchTag } from "../src/etag.js";
import { keylessDocument, fixture } from "./helpers.js";

async function catalogOf(name) {
  const catalog = new Catalog({ request: async () => ({ data: fixture(name).body }) });
  await catalog.load();
  return catalog;
}

test("config: https URL and token load; an /api/v1 or /api/v2 suffix is removed", () => {
  for (const suffix of ["", "/", "/api/v1", "/api/v1/", "/api/v2", "/api/v2/"]) {
    const c = loadConfig({ FOG_URL: `https://fog.example/fog${suffix}`, FOG_TOKEN: " t " });
    assert.deepEqual(c.errors, []);
    assert.equal(c.url, "https://fog.example/fog");
    assert.equal(c.token, "t");
  }
});

test("config: missing values are named", () => {
  const c = loadConfig({});
  assert.equal(c.errors.length, 2);
  assert.match(c.errors.join(" "), /FOG_URL/);
  assert.match(c.errors.join(" "), /FOG_TOKEN/);
});

test("config: http:// is refused unless FOG_ALLOW_HTTP=1", () => {
  assert.match(loadConfig({ FOG_URL: "http://fog/fog", FOG_TOKEN: "t" }).errors.join(), /clear text/);
  assert.deepEqual(loadConfig({ FOG_URL: "http://fog/fog", FOG_TOKEN: "t", FOG_ALLOW_HTTP: "1" }).errors, []);
  assert.match(loadConfig({ FOG_URL: "ftp://fog/fog", FOG_TOKEN: "t" }).errors.join(), /https/);
});

test("config: a token set as the URL is not repeated", () => {
  assert.doesNotMatch(loadConfig({ FOG_URL: "fog_secretvalue", FOG_TOKEN: "x" }).errors.join(), /secretvalue/);
});

test("shape: masks the fields the document marks, at any depth, keeps empty values and flags", async () => {
  const marks = (await catalogOf("openapi")).marks();
  // Added by hand: FOG withholds these from the captured answers.
  const rec = { ...fixture("host").body, ADPass: "hunter2", nested: [{ pass: "x" }], token: "", key: null, productKey: false, agentFingerprint: "shown" };
  const out = shape(rec, marks);
  assert.match(out.ADPass, /^<redacted sha256:[0-9a-f]{8}>$/);
  assert.match(out.nested[0].pass, /^<redacted/);
  assert.equal(out.token, "");
  assert.equal(out.key, null);
  assert.equal(out.agentFingerprint, "shown");
  assert.match(shape({ clientSecret: "hunter2" }, marks).clientSecret, /^<redacted/, "the list of names is a floor");
  assert.equal(out.productKey, false);
  assert.ok(!JSON.stringify(out).includes("hunter2"));
});

test("catalog: a secret shown one time is marked in the answer and absent from the request", async () => {
  const catalog = await catalogOf("openapi");
  const once = [...catalog.resources.values()].flatMap((r) => r.operations.filter((o) => o.once.length).map((o) => [`${o.method} ${o.path}`, ...o.once]));
  assert.deepEqual(once.sort(), [
    ["POST /agent-tokens", "token"], ["POST /boot-pins", "pin"], ["POST /webhooks", "secret"],
    ["POST /webhooks/{id}/actions/rotate-secret", "secret"],
  ]);
});

test("shape: a mask does not tell the length of the value", async () => {
  const marks = (await catalogOf("openapi")).marks();
  const masks = ["x", "x".repeat(40)].map((pass) => shape({ pass }, marks).pass);
  assert.equal(masks[0].length, masks[1].length);
  assert.notEqual(masks[0], masks[1]);
  for (const m of masks) assert.match(m, /^<redacted sha256:[0-9a-f]{8}>$/);
});

test("confirm: a token works once, for the same signature, before it expires", () => {
  let now = 0;
  const store = new ConfirmStore(() => now);
  const sig = signature({ b: 1, a: 2 });
  assert.equal(sig, signature({ a: 2, b: 1 }));

  const t1 = store.issue(sig, "etag-1");
  assert.equal(store.consume(t1, signature({ a: 2, b: 9 })), null, "other arguments");
  const entry = store.consume(t1, sig);
  assert.equal(entry.kept, "etag-1", "the kept preview state comes back");
  assert.equal(store.consume(t1, sig), null, "second use");

  store.restore(t1, entry);
  assert.equal(store.consume(t1, sig).kept, "etag-1", "a restored token works once more, with its state");

  const t2 = store.issue(sig);
  now += TTL_MS;
  assert.equal(store.consume(t2, sig), null, "expired");
  assert.equal(store.consume(undefined, sig), null);
});

test("catalog: resources, plugin resources and version 1 names come from the document", async () => {
  const catalog = await catalogOf("openapi");
  assert.ok(catalog.names().includes("hosts"));
  assert.ok(catalog.names().includes("ext/subnet-groups"));
  assert.ok(!catalog.names().includes("openapi"), "a document of the server is not a list of records");
  assert.equal((await catalog.resource("host")).name, "hosts");
  assert.equal((await catalog.resource("multicastsession")).name, "multicast-sessions");
  assert.equal((await catalog.resource("/hosts/")).name, "hosts");
  assert.equal((await catalog.resource("subnetgroup")).name, "ext/subnet-groups");
  await assert.rejects(catalog.resource("os"), /no resource "os"\. Its resources are: .*hosts, /);
});

test("catalog: a plugin installed later is found after a minute", async () => {
  const doc = fixture("openapi").body;
  const without = { ...doc, paths: Object.fromEntries(Object.entries(doc.paths).filter(([p]) => !p.startsWith("/ext/"))) };
  const answers = [without, doc];
  const catalog = new Catalog({ request: async () => ({ data: answers.shift() }) });
  await assert.rejects(catalog.resource("ext/subnet-groups"), /no resource/);
  assert.equal(answers.length, 1, "not read again at once");
  catalog.readAt = 0;
  assert.equal((await catalog.resource("ext/subnet-groups")).name, "ext/subnet-groups");
});

test("catalog: fields, filters and sorts of a resource", async () => {
  const catalog = await catalogOf("openapi");
  const hosts = await catalog.resource("hosts");
  const fields = catalog.fields(hosts);
  assert.equal(fields.id, "integer, read-only");
  assert.equal(fields.imageId, "integer or null");
  assert.equal(fields.name, "string, required to create");
  assert.equal(fields.adPass, "password, never returned");
  assert.equal(fields.macs, "list of string");
  assert.deepEqual(catalog.filters(hosts).get("useAd"), { type: "boolean", operators: ["ne"] });
  assert.ok(catalog.filters(hosts).get("name").operators.includes("like"));
  assert.ok(catalog.sorts(hosts).includes("name"));
  assert.ok(!catalog.sorts(hosts).some((s) => s.startsWith("-")));
});

test("catalog: a version 1 name means the resource that has each record, not a view of it", async () => {
  const { body } = fixture("openapi");
  // Added by hand, as FOG serves it: the export is before /hosts, with the same noun.
  const view = { get: { ...body.paths["/hosts"].get, operationId: "Host_PeerExport" } };
  const doc = { ...body, paths: { "/remote-export/hosts": view, ...body.paths } };
  const catalog = new Catalog({ request: async () => ({ data: doc }) });
  await catalog.load();
  assert.equal((await catalog.resource("host")).name, "hosts");
  assert.equal((await catalog.resource("remote-export/hosts")).name, "remote-export/hosts");
});

test("catalog: an operation that takes no Idempotency-Key is known", async () => {
  const create = async (catalog) => catalog.operation(await catalog.resource("webhooks"), "create");
  const older = new Catalog({ request: async () => ({ data: keylessDocument().body }) });
  await older.load();
  assert.equal((await create(older)).keyed, false, "an older FOG refuses an Idempotency-Key there");
  const catalog = await catalogOf("openapi");
  assert.equal((await create(catalog)).keyed, true);
  assert.equal(catalog.operation(await catalog.resource("hosts"), "create").keyed, true);
});

test("ifMatchTag: the body field wins, and the header is used as received", () => {
  assert.equal(ifMatchTag({ etag: '"body"' }, 'W/"header-gzip"'), '"body"');
  for (const header of ['"a"', 'W/"a"', '"a-gzip"', 'W/"a-gzip"']) {
    assert.equal(ifMatchTag({ id: 1 }, header), header);
  }
  // A field that is not a tag never hides the header.
  for (const etag of [null, "", 5]) assert.equal(ifMatchTag({ etag }, '"a"'), '"a"');
  assert.equal(ifMatchTag({ id: 1 }, null), undefined);
  assert.equal(ifMatchTag(null, undefined), undefined);
});
