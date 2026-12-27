/**
 * Which FOG API this server uses: "v2" (FOG 1.9 and later) or "v1" (FOG 1.8).
 *
 * The choice is made before the MCP client connects. The tools have the same
 * names on both, but not the same arguments, and a client reads the arguments
 * when it connects. When FOG gives no answer at that time, v2 is a guess, and
 * createServer() can still change to v1 later.
 *
 * FOG_API=v1 or v2 makes the choice without a question to FOG.
 */

// Milliseconds for one question. An MCP client waits for this server to start.
const PROBE_MS = 8000;

/** Whether FOG has this API: any answer but a 404 says yes. Null when there is no answer. */
async function has(config, path, probeMs) {
  try {
    const res = await fetch(`${config.url}${path}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${config.token}` },
      // Never follow a redirect: the token would go with it.
      redirect: "manual",
      signal: AbortSignal.timeout(probeMs),
    });
    await res.body?.cancel();
    return res.status !== 404;
  } catch {
    return null;
  }
}

/**
 * v1 only when FOG says that it has no v2 and that it has v1. In every other
 * case v2, whose first tool call says what is wrong: no connection, a wrong
 * FOG_URL, a refused token.
 */
export async function chooseApi(config, { probeMs = PROBE_MS } = {}) {
  if (config.api) return config.api;
  if (config.errors.length) return "v2";
  if ((await has(config, "/api/v2/server-information", probeMs)) !== false) return "v2";
  return (await hasV1(config, { probeMs })) ? "v1" : "v2";
}

/** Whether FOG has /api/v1. */
export async function hasV1(config, { probeMs = PROBE_MS } = {}) {
  return (await has(config, "/api/v1/system/info", probeMs)) === true;
}
