/**
 * Reads the server configuration from the environment.
 *
 * FOG_URL   The FOG web root, for example https://fog.example.com/fog.
 *           A trailing /api/v1 or /api/v2 is accepted and removed.
 * FOG_TOKEN A FOG API token (Users > API tab), sent as a Bearer token.
 *           FOG applies the token owner's roles and the token's scopes,
 *           so this server can do only what that user can do.
 * FOG_ALLOW_HTTP=1  Permits an http:// FOG_URL. Without it the server
 *           refuses to send the token over plain HTTP.
 * FOG_API   v1 or v2. Without it, the server asks FOG (see api.js).
 */
export function loadConfig(env = process.env) {
  const errors = [];
  const url = (env.FOG_URL || "").trim().replace(/\/+$/, "").replace(/\/api\/v[12]$/, "").replace(/\/+$/, "");
  const token = (env.FOG_TOKEN || "").trim();

  if (!url) errors.push("FOG_URL is not set (example: https://fog.example.com/fog).");
  if (!token) errors.push("FOG_TOKEN is not set (issue one on your user's API tab in FOG).");

  const api = (env.FOG_API || "").trim().toLowerCase();
  if (api && api !== "v1" && api !== "v2") errors.push("FOG_API must be v1 or v2. Leave it out to let fog-mcp choose.");

  if (url) {
    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      // The value is not repeated: it can be the token, set in the wrong variable.
      errors.push("FOG_URL is not a valid URL (example: https://fog.example.com/fog).");
    }
    if (parsed && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      errors.push(`FOG_URL must start with https:// (got ${parsed.protocol}).`);
    }
    // The token is a full credential for its owner. A plain-HTTP request
    // exposes it to the network before FOG can refuse it, so the refusal
    // happens here, before anything is sent.
    if (parsed && parsed.protocol === "http:" && env.FOG_ALLOW_HTTP !== "1") {
      errors.push("FOG_URL uses http://, which sends the token in clear text. Use https://, or set FOG_ALLOW_HTTP=1 to accept that risk.");
    }
  }

  return { errors, url, token, allowHttp: env.FOG_ALLOW_HTTP === "1", api };
}
