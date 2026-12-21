#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { FogClient } from "./client.js";
import { ConfirmStore } from "./confirm.js";
import { registerTools } from "./tools.js";

const { version } = createRequire(import.meta.url)("../package.json");

/** Builds the server; the tests call this with a fake fetch. */
export function createServer(env = process.env, fetchImpl = globalThis.fetch) {
  const config = loadConfig(env);
  const server = new McpServer({ name: "fog", version });
  registerTools(server, {
    client: new FogClient(config, fetchImpl),
    confirm: new ConfirmStore(),
    configErrors: config.errors,
  });
  return server;
}

// Run only as the entry point. npx starts it through a bin symlink, so
// compare real paths, not the path the process was started with.
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
