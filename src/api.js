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

/** The status and the JSON of an answer, or null when there is no answer. */
async function ask(config, path, probeMs) {
  try {
    const res = await fetch(`${config.url}${path}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${config.token}` },
      // Never follow a redirect: the token would go with it.
      redirect: "manual",
      signal: AbortSignal.timeout(probeMs),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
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
  if ((await ask(config, "/api/v2/server-information", probeMs))?.status !== 404) return "v2";
  return (await hasV1(config, { probeMs })) ? "v1" : "v2";
}

/**
 * Whether FOG has /api/v1. Only FOG's own answer says yes: another web server at
 * a wrong FOG_URL, or a FOG that is starting, can answer anything. The 403 is
 * FOG's refusal of a token over plain HTTP, which the first call then shows.
 */
export async function hasV1(config, { probeMs = PROBE_MS } = {}) {
  const answer = await ask(config, "/api/v1/system/info", probeMs);
  return Boolean((answer?.status === 200 && answer.body?.version) || answer?.body?.code === "auth.tls_required");
}
