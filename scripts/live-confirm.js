#!/usr/bin/env node
/**
 * Live check of the two-call confirm on a LAB FOG server. It CHANGES the
 * server: it queues a Hardware Inventory task (no wake-on-LAN) on the host
 * id given, then cancels it. Usage:
 *
 *   FOG_URL=... FOG_TOKEN=... node scripts/live-confirm.js <host-id>
 */
import { startClient, callAndPrint, usesV1 } from "./lib.js";

const id = Number(process.argv[2]);
if (!id) {
  console.error("usage: live-confirm.js <host-id>");
  process.exit(2);
}
const client = await startClient("fog-mcp-live");
const call = (name, args) => callAndPrint(client, name, args).then((r) => r.json);

const target = (await usesV1(client)) ? "host" : "hosts";
const start = { target, id, task_type: "Hardware Inventory", options: { wol: false } };
const p = await call("fog_start_task", start);
// A token issued for one host must not act on another: this call fails.
await call("fog_start_task", { ...start, id: id + 100000, confirm_token: p.confirm_token });
await call("fog_start_task", { ...start, confirm_token: p.confirm_token });
await call("fog_active_tasks", {});
const c = await call("fog_cancel_task", { target, id });
await call("fog_cancel_task", { target, id, confirm_token: c.confirm_token });
await call("fog_active_tasks", {});
await client.close();
