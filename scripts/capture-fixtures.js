#!/usr/bin/env node
/**
 * Writes test/fixtures/ from the answers of a scratch FOG, so the tests hold
 * what FOG sends. It CHANGES the server: run it on a new scratch FOG only
 * (test/live/live.test.js says how to start one). It refuses a server that
 * is not on this machine. Usage:
 *
 *   FOG_URL=... FOG_TOKEN=... FOG_TOKEN_READONLY=... NODE_EXTRA_CA_CERTS=... node scripts/capture-fixtures.js
 *
 * Each file is { status, headers, body }, with the headers the tests need.
 */
import { writeFileSync } from "node:fs";

const { FOG_URL, FOG_TOKEN, FOG_TOKEN_READONLY } = process.env;
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(FOG_URL).hostname)) throw new Error("FOG_URL is not on this machine.");

const HEADERS = ["etag", "fog-request-id", "location", "www-authenticate", "cache-control"];

async function send(method, path, body, headers = {}, token = FOG_TOKEN) {
  const res = await fetch(`${FOG_URL}/api/v2${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: Object.fromEntries(HEADERS.filter((h) => res.headers.has(h)).map((h) => [h, res.headers.get(h)])),
    body: text ? JSON.parse(text) : null,
  };
}

function write(name, value) {
  writeFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), `${JSON.stringify(value, null, name.startsWith("openapi") ? 0 : 2)}\n`);
}

async function save(name, ...request) {
  const answer = await send(...request);
  write(name, answer);
  console.log(`${answer.status} ${name}`);
  return answer;
}

/** The document, cut to some resources, their 2xx answers and the components these use. */
function cut(doc, keep) {
  const paths = {};
  for (const [path, item] of Object.entries(doc.paths)) {
    if (!keep.includes(path.slice(1).split("/{id}")[0])) continue;
    paths[path] = {};
    for (const [method, op] of Object.entries(item)) {
      paths[path][method] = { ...op, responses: Object.fromEntries(Object.entries(op.responses).filter(([s]) => s < "300")) };
    }
  }
  const components = {};
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string") {
      const [, , kind, name] = value.$ref.split("/");
      components[kind] ??= {};
      if (!components[kind][name]) {
        components[kind][name] = doc.components[kind][name];
        visit(components[kind][name]);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(paths);
  return { openapi: doc.openapi, info: doc.info, "x-fog-paging": doc["x-fog-paging"], paths, components };
}

async function openapi(name, keep) {
  const answer = await send("GET", "/openapi");
  write(name, { ...answer, body: cut(answer.body, keep) });
  console.log(`${answer.status} ${name}`);
}

/** Saves an answer that holds a one-time secret, with an example in its place. */
async function saveIssued(name, field, path, body) {
  const answer = await send("POST", path, body);
  if (!answer.body[field]) throw new Error(`No ${field}: ${answer.status} ${answer.body.detail}`);
  answer.body[field] = `example-${field}`;
  write(name, answer);
  console.log(`${answer.status} ${name}`);
}

await openapi("openapi", [
  "openapi", "server-information", "hosts", "groups", "tasks", "task-types", "scheduled-tasks", "multicast-sessions", "images",
  "storage-nodes", "storage-groups", "mac-address-associations", "inventories", "snapins", "printers", "settings", "users",
  "webhooks", "boot-pins", "agent-tokens", "agent-enrollments", "ext/subnet-groups", "ext/ldap-servers",
]);
await save("server-information", "GET", "/server-information");
await save("task-types", "GET", "/task-types?fields=name&limit=500");
await save("storage-nodes", "GET", "/storage-nodes?limit=500");
await save("storage-groups", "GET", "/storage-groups?fields=name&limit=500");
const settings = (await send("GET", "/settings?limit=1000")).body.data;
await save("setting-secret", "GET", `/settings/${settings.find((s) => s.name === "FOG_AD_DEFAULT_PASSWORD").id}`);
await save("setting", "GET", `/settings/${settings.find((s) => s.name === "FOG_AD_DEFAULT_USER").id}`);
await save("empty-list", "GET", "/multicast-sessions?filter[stateId][lte]=3&limit=200");

const image = (await send("POST", "/images", { name: "win11", path: "win11", imageTypeId: 1, imagePartitionTypeId: 1, osId: 9 })).body.id;
await send("POST", "/images", { name: "debian", path: "debian", imageTypeId: 1, imagePartitionTypeId: 1, osId: 50 });
await save("images-page", "GET", "/images?limit=1");
await save("image", "GET", `/images/${image}?fields=name`);

const created = await save("host-created", "POST", "/hosts", { name: "lab-pc-01", description: "one", macs: ["02:00:00:00:00:01"], imageId: image, ip: "192.0.2.10" });
const host = `/hosts/${created.body.id}`;
const group = (await send("POST", "/groups", { name: "lab", hostIds: [created.body.id] })).body.id;
const read = await save("host", "GET", host);
await save("hosts-list", "GET", "/hosts?filter[name][like]=*lab*&limit=20");
await save("macs-list", "GET", "/mac-address-associations?filter[mac]=02:00:00:00:00:01&limit=20");
await save("group", "GET", `/groups/${group}`);
await save("host-updated", "PATCH", host, { description: "two" }, { "if-match": read.headers.etag });
await save("host-412", "PATCH", host, { description: "three" }, { "if-match": read.headers.etag });
await save("host-422", "PATCH", host, { imageID: 3, id: 999 });
await save("hosts-422", "GET", "/hosts?fields=primac");
await save("host-404", "GET", "/hosts/999999");
await save("route-404", "GET", "/no-such-resource");
await save("task-started", "POST", `${host}/tasks`, { taskTypeId: 10, wol: false });
await save("task-kept", "POST", `${host}/tasks`, { taskTypeId: 10, wol: false });
await save("tasks-active", "GET", "/tasks?filter[stateId][lte]=3&limit=500");
await save("canceled-204", "POST", `${host}/actions/cancel-task`);
await save("cancel-409", "POST", `${host}/actions/cancel-task`);
await save("forbidden-403", "GET", "/tasks", undefined, {}, FOG_TOKEN_READONLY);
await save("token-401", "GET", "/hosts", undefined, {}, "not-a-token");
const subnets = await save("subnetgroup-created", "POST", "/ext/subnet-groups", { name: "lab", groupId: group, subnets: "192.0.2.0/24" });
await save("deleted-204", "DELETE", `/ext/subnet-groups/${subnets.body.id}`);
await saveIssued("webhook-created", "secret", "/webhooks", { name: "fixture", url: "https://198.51.100.7/hook", events: ["host.created"] });
await saveIssued("boot-pin-created", "pin", "/boot-pins", { imageId: image });
await saveIssued("agent-token-created", "token", "/agent-tokens", { name: "fixture", expiresTime: new Date(Date.now() + 86400000).toISOString() });
