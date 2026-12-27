import { FogApiError, FogConnectionError, FogError, FogPreconditionFailedError } from "@fogproject/sdk";

/** One line for the user: the SDK's error family, the code, the text, each field error and the request id. */
export function describe(e, server) {
  if (e instanceof FogConnectionError) return `${e.name}: ${e.message} The server is ${server}.`;
  if (!(e instanceof FogApiError)) return e.message;

  let text = `${e.name}: ${e.message}`;
  // The detail often repeats the only field error word for word.
  const errors = e.errors.filter((f) => !e.detail.includes(f.message));
  if (errors.length) text += ` Refused: ${errors.map((f) => `${f.field} (${f.code}): ${f.message}`).join(" ")}`;
  if (e.hint) text += ` ${e.hint}`;
  // FOG names the permission a scoped token missed (RFC 6750 3.1).
  const scope = /insufficient_scope[^]*?scope="([^"]+)"/.exec(e.headers.get("www-authenticate") || "");
  if (scope) text += ` The token's scope does not include ${scope[1]}; its owner holds it, so a token with that scope would succeed.`;
  if (e instanceof FogPreconditionFailedError) {
    text += " The record is not the one the preview showed: another change was saved after it, or an earlier attempt of this" +
      " same call was saved and its answer was lost. Call again without confirm_token to see the record as it is now.";
  }
  if (e.requestId) text += ` FOG-Request-Id: ${e.requestId}`;
  return text;
}

/**
 * Whether FOG may have done the work although the call failed. A 4xx is an
 * answer: FOG refused. The exceptions are 429 and the 409 that says the
 * first request still runs. A FogError that is not an answer and not a
 * connection error was raised before anything was sent.
 */
export function outcomeUnknown(e) {
  if (e instanceof FogApiError) {
    return e.status < 400 || e.status >= 500 || e.status === 429 || e.code === "idempotency.in_progress";
  }
  return !(e instanceof FogError) || e instanceof FogConnectionError;
}
