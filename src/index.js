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
import { chooseApi } from "./api.js";
import { FogClient as FogClientV1 } from "./v1/client.js";
import { registerTools as registerToolsV1 } from "./v1/tools.js";

const { version } = createRequire(import.meta.url)("../package.json");

// Seconds for one attempt of one request.
const TIMEOUT = 30;

// Milliseconds for a whole tool call: every request, attempt and wait of it.
// MCP clients give up on a call after a minute, and then nobody reads an
// answer that says the outcome is unknown.
export const CALL_MS = 50000;

/** Builds the server for the API that FOG has. */
export async function start(env = process.env) {
  return (await chooseApi(loadConfig(env))) === "v1" ? createServerV1(env) : createServer(env);
}

/** Builds the server on /api/v1, for FOG 1.8. The tests give a fake fetch. */
export function createServerV1(env = process.env, fetchImpl = globalThis.fetch) {
  const { errors, url, token } = loadConfig(env);
  const server = new McpServer({ name: "fog", version });
  registerToolsV1(server, {
    client: new FogClientV1({ apiBase: url ? `${url}/api/v1` : "", token }, fetchImpl),
    confirm: new ConfirmStore(),
    configErrors: errors,
  });
  return server;
}

/** Builds the server on /api/v2. The tests give a shorter callMs. */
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
  const server = await start();
  await server.connect(new StdioServerTransport());
}
