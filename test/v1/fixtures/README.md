# Test fixtures

Each file is a real FOG response, captured on 2026-12-21 from a lab server
running FOG 1.9.0-beta.333 with a Bearer token, through `/fog/api/v1`.
The one exception is `forbidden-403.json`; see the note below the table.

| File | Request |
|---|---|
| `openapi.json` | `GET /system/openapi`, cut to the resources the tests use, to `operationId`, `summary` and `x-fog-permission` per operation, and to the `x-fog-sensitive` marks of each schema |
| `image-page.json` | `GET /image?start=0&length=2&sort=-id&fields=name` |
| `system-info.json` | `GET /system/info` |
| `host-105.json` | `GET /host/105` |
| `host-list.json` | `GET /host?cursor=&length=1` |
| `host-search.json` | `GET /host/search/win?start=0&length=2` |
| `host-404.json` | `GET /host/999999` (404 problem) |
| `host-422.json` | `GET /host?start=0&length=1&fields=primac` (422 unknown field) |
| `mac-list.json` | `GET /macaddressassociation?cursor=&length=1` |
| `group-2.json` | `GET /group/2` |
| `tasktype-names.json` | `GET /tasktype/names` |
| `task-current.json` | `GET /task/current?start=0&length=1`, with one Hardware Inventory task queued (then canceled) |
| `multicastsession-current.json` | `GET /multicastsession/current?start=0&length=200`, no active session |
| `storagenode-3.json` | `GET /storagenode/3` |

`forbidden-403.json` is the body that `Authorization::_sendForbidden()` writes
in FOG 1.8.0 (`packages/web/src/Auth/Authorization.php`). The scope test pairs
it with the header that `Authorization::sendScopeHeader()` writes, in the same
format. A real capture needs a token with a narrowed scope, which the lab did
not have.

FOG withholds credential fields from these answers. The redaction test adds
one by hand, and says so.
