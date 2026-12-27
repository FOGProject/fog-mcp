/**
 * Shared by the live scripts: start this MCP server over stdio with the
 * caller's environment (FOG_URL, FOG_TOKEN), and call a tool with a
 * one-line printout of the result.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

export async function startClient(name) {
  const client = new Client({ name, version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: process.env,
    stderr: "inherit",
  }));
  return client;
}

/** Whether the server uses /api/v1, where resources have other names. */
export async function usesV1(client) {
  const { tools } = await client.listTools();
  return "start" in tools.find((t) => t.name === "fog_list").inputSchema.properties;
}

/** Calls one tool, prints it, and returns { isError, json }. */
export async function callAndPrint(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  console.log(`${res.isError ? "FAIL" : "ok  "} ${name} ${JSON.stringify(args)}\n     ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  return { isError: Boolean(res.isError), json: res.isError ? null : JSON.parse(text) };
}
