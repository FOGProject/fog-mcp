#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { FogClient, StaticToken } from "@fogproject/sdk";
import { Catalog } from "./catalog.js";
import { ConfirmStore } from "./confirm.js";
import { registerTools } from "./tools.js";

const { version } = createRequire(import.meta.url)("../package.json");

// Seconds for one attempt of one request.
const TIMEOUT = 30;

// Milliseconds for a whole tool call: every request, attempt and wait of it.
// MCP clients give up on a call after a minute, and then nobody reads an
// answer that says the outcome is unknown.
export const CALL_MS = 50000;

/** Builds the server. The tests give a shorter callMs. */
export function createServer(env = process.env, { callMs = CALL_MS } = {}) {
  const { errors, url, token, allowHttp } = loadConfig(env);
  let fog = null;
  if (!errors.length) {
    try {
      fog = new FogClient({
        baseUrl: url,
        credential: new StaticToken(token),
        allowHttp,
        timeout: TIMEOUT,
        appId: `fog-mcp/${version}`,
      });
    } catch (e) {
      errors.push(`FOG_URL is not usable. ${e.message}`);
    }
  }
  const server = new McpServer({ name: "fog", version });
  registerTools(server, {
    fog,
    catalog: new Catalog(fog),
    confirm: new ConfirmStore(),
    configErrors: errors,
    url,
    token,
    callMs,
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
