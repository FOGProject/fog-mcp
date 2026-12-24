/**
 * The tag to send as If-Match for a record that was just read: the `etag`
 * field of the body when FOG sent one, otherwise the ETag header. Undefined
 * when there is neither.
 *
 * The tag goes back exactly as FOG sent it. Never strip W/ or -gzip here: a
 * web server that compresses an answer can change the header, and only FOG
 * can say whether a changed tag still names the same version. No web server
 * changes the body field.
 */
export function ifMatchTag(record, header) {
  const tag = record?.etag;
  return (typeof tag === "string" && tag !== "" ? tag : header) || undefined;
}
