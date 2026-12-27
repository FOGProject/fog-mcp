# Changelog

## 0.2.0-preview.1

fog-mcp now uses FOG's REST API v2 on FOG 1.9, through the FOG TypeScript SDK. API
v2 is a preview: a name in it can still change. FOG 1.8 has no API v2: there
fog-mcp keeps the v1 tools of 0.1.0.

### Needs

- FOG 1.8 or later.
- Node.js 20.18.1 or later.

### Changed on FOG 1.9

- The tool names, the two-call confirm, and the environment variables are the
  same.
- Resources and fields have their v2 names: `hosts` and `imageId`, where 0.1
  had `host` and `imageID`. Most v1 resource names still work. The v1 field
  names do not.
- A plugin's resource is `ext/<name>`, for example `ext/locations`.
- `fog_list` and `fog_list_images` page with `cursor` and `next_cursor`, in
  place of `start` and `next_start`.
- `fog_list` and `fog_count` filters are fields with a value or an operator. A
  wildcard needs the `like` operator: `{"name": {"like": "lab*"}}`, where 0.1
  took `{"name": "lab*"}`. The old form is refused, with the new one in the
  message.
- A filter takes one value for a field. An any-of list (`[3,4]`, or `"3,4"`) does
  not work: v2 has no any-of filter. Make one call for each value.
- `fog_search` looks in one field: the name, or the text field you name in
  `field`. A resource without a name needs `field`.
- `fog_get` has no `expand`. `fog_host_summary` still names the image, groups,
  snapins and printers of a host.
- `fog_storage_status` shows `activeTasks`, the active tasks that name the node,
  in place of `clientload`.
- `fog_start_task` takes the group option `imageId`, in place of `imageID`.
- An answer keeps a value that starts with HTML markup, such as a description
  `<b>lab</b>`. 0.1 left such a field out.
- `fog_cancel_task` does not cancel a scheduled task: v2 has no cancel for it.
  Delete it with `fog_delete` on `scheduled-tasks`.

### Added

- The server asks FOG which API it has when it starts, and uses v2 or v1.
  `FOG_API=v1` or `FOG_API=v2` makes the choice.

### Added on FOG 1.9

- `fog_resources` shows the fields, filters and sorts of a resource.
- A preview shows the server and the request that the confirmed call sends.
- A tool call ends after 50 seconds, before an MCP client gives up on it, so the
  message that an outcome is unknown arrives.
- A delete is tied to its preview, as an update is: if the record changed after
  the preview, FOG refuses.
- `If-Match` holds the `etag` field of a record when FOG sends one, and otherwise
  the `ETag` header as received.
- `fog_create` makes webhooks, boot PINs and agent tokens. The preview says that
  the answer holds a secret, and the confirmed call shows the secret one time.
- Credentials are masked where FOG's document marks them, a plugin's too, and by
  name where it does not. An error masks them too. The value of a setting in the
  preview of a `fog_create` is not masked.
- An error shows FOG's error code, each refused field, and the FOG-Request-Id.
- The API token is removed from every answer, also when FOG sends it back.

## 0.1.0

First version, on FOG's REST API v1. It works with FOG 1.8.0 and later.
