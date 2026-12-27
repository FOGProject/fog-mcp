import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFilter } from "../../src/v1/client.js";
import { shape } from "../../src/v1/shape.js";
import { fixture } from "./helpers.js";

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
