#!/usr/bin/env node
/**
 * Read-only smoke test against a real FOG server.
 *
 * Starts this MCP server over stdio with the caller's FOG_URL and FOG_TOKEN,
 * lists its tools, and calls each read tool once. It calls fog_start_task
 * WITHOUT a confirm_token, which only previews: nothing on the FOG server
 * changes. Usage:
 *
 *   FOG_URL=https://fog.example/fog FOG_TOKEN=... node scripts/smoke.js [host-name]
 */
import { startClient, callAndPrint, usesV1 } from "./lib.js";

const hostQuery = process.argv[2] || "a";
const client = await startClient("fog-mcp-smoke");

let failed = 0;
async function step(name, args) {
  const res = await callAndPrint(client, name, args);
  if (res.isError) failed++;
  return res.json;
}

const [hosts, images] = (await usesV1(client)) ? ["host", "image"] : ["hosts", "images"];
const { tools } = await client.listTools();
console.log(`tools: ${tools.map((t) => t.name).join(", ")}`);
await step("fog_server_info");
const found = await step("fog_find_host", { query: hostQuery, limit: 3 });
const host = found && found.hosts[0];
if (host) {
  await step("fog_host_summary", { id: host.id });
  const mac = host.macs?.[0] ?? host.primac;
  if (mac) await step("fog_find_host", { query: mac });
  await step("fog_start_task", { target: hosts, id: host.id, task_type: "Hardware Inventory" });
}
await step("fog_list_images", { limit: 3 });
await step("fog_storage_status");
await step("fog_task_types");
await step("fog_active_tasks");
await step("fog_resources");
await step("fog_list", { resource: images, limit: 2, sort: "-id", fields: ["name"] });
await step("fog_count", { resource: hosts });
await step("fog_search", { resource: images, term: "win", limit: 2 });
await client.close();
console.log(failed ? `${failed} step(s) failed` : "all steps passed");
process.exit(failed ? 1 : 0);
