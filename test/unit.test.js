import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { encodeFilter } from "../src/client.js";
import { shape } from "../src/shape.js";
import { ifMatchTag } from "../src/etag.js";
import { ConfirmStore, signature, TTL_MS } from "../src/confirm.js";
import { fixture } from "./helpers.js";

test("config: https URL and token load; /api/v1 suffix is removed", () => {
  const c = loadConfig({ FOG_URL: "https://fog.example/fog/api/v1/", FOG_TOKEN: " t " });
  assert.deepEqual(c.errors, []);
  assert.equal(c.apiBase, "https://fog.example/fog/api/v1");
  assert.equal(c.token, "t");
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

test("filter: & = % in a value stay inside that field after FOG's decode", () => {
  const where = { name: "a&b=c", description: "50%+x", id: [3, 4] };
  const encoded = encodeFilter(where);
  // FOG decodes the HTTP query once, then parse_str() decodes once more.
  const url = new URL("https://x/?" + new URLSearchParams({ filter: encoded }));
  const fogSide = new URLSearchParams(url.searchParams.get("filter"));
  assert.equal(fogSide.get("name"), "a&b=c");
  assert.equal(fogSide.get("description"), "50%+x");
  // FOG reads a comma as "any of"; an array arrives in that form.
  assert.equal(fogSide.get("id"), "3,4");
  assert.equal(encodeFilter({ a: null, b: undefined }), "");
});

test("filter: true and false become the flag values 1 and 0", () => {
  const fogSide = new URLSearchParams(encodeFilter({ isEnabled: true, protected: false }));
  assert.equal(fogSide.get("isEnabled"), "1");
  assert.equal(fogSide.get("protected"), "0");
});

test("shape: drops grid markup, keeps the plain counterparts", () => {
  const row = fixture("host-list").data[0];
  assert.match(row.mainlink, /^<a /);
  const out = shape(row);
  assert.equal(out.mainlink, undefined);
  assert.equal(out.pingstatus, undefined);
  assert.equal(out.name, row.name);
  assert.equal(out.pingstatustext, row.pingstatustext);
});

test("shape: masks credential keys at any depth, keeps empty values", () => {
  // Added by hand: FOG withholds these from the captured answers.
  const rec = { ...fixture("host-105"), ADPass: "hunter2", nested: [{ pass: "x" }], token: "", sec_tok: null };
  const out = shape(rec);
  assert.match(out.ADPass, /^<redacted 7 chars sha256:[0-9a-f]{8}>$/);
  assert.match(out.nested[0].pass, /^<redacted/);
  assert.equal(out.token, "");
  assert.equal(out.sec_tok, null);
  assert.ok(!JSON.stringify(out).includes("hunter2"));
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
