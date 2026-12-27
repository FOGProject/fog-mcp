/**
 * The tag to send as If-Match for a record that was just read: the `etag`
 * field of the body when FOG sent one, otherwise the ETag header. Undefined
 * when there is neither.
 *
 * The tag goes back exactly as FOG sent it. Never strip W/ or -gzip here: a
 * web server that compresses an answer can change the header, and only FOG
 * can say whether a changed tag still names the same version. No web server
 * changes the body field.
 *
 * /api/v2 compares If-Match strongly (RFC 9110), so a changed tag gets 412.
 * /api/v1 strips W/ and -gzip or -br before it compares. The v1 of FOG 1.8.0
 * and 1.8.1 does not strip yet (FOGProject/fogproject#3238).
 */
export function ifMatchTag(record, header) {
  const tag = record?.etag;
  return (typeof tag === "string" && tag !== "" ? tag : header) || undefined;
}
