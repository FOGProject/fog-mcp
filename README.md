# fog-mcp

An [MCP](https://modelcontextprotocol.io) server for [FOG Project](https://fogproject.org).
It connects an AI assistant to your FOG server through the FOG REST API. The
assistant can be Claude Desktop, Claude Code, or any MCP client. It can find
hosts, check storage and tasks, and queue imaging tasks.

The server acts as one FOG user, through that user's API token. FOG applies the
user's roles and the token's scopes to every request, so the assistant can do
only what that user can do.

## Requirements

- FOG 1.8 or later. With FOG 1.9 the server uses `/api/v2`, which is a preview: a
  name in it can still change. With FOG 1.8 it uses `/api/v1`. See
  [API version](#api-version) below.
- Node.js 20.18.1 or later on the machine that runs the MCP client.
- HTTPS to the FOG server. See `FOG_ALLOW_HTTP` below.

## Set up

### 1. Issue an API token in FOG

Go to **Users → List All Users → *the user* → API**, and use the **API Tokens**
card. Name the token for what uses it, for example `claude-desktop`. FOG shows
the token once. Copy it then.

Pick the token's **Access**:

| Access | Use it when |
|---|---|
| Read-only | The assistant only looks: find hosts, read inventory, check tasks. Write tools then answer 403. |
| Custom | The assistant needs some actions, for example `host.view`, `host.task`, `tasktype.*`. |
| Full access | The assistant does everything the user can do. |

Prefer a separate FOG user with a narrow role, or a Read-only token. The
[API documentation](https://docs.fogproject.org/en/latest/1.6/kb/integrations/api)
describes tokens and scopes.

### 2. Add the server to your MCP client

The server reads its settings from the environment:

| Variable | Value |
|---|---|
| `FOG_URL` | The FOG web root, for example `https://fog.example.com/fog`. A trailing `/api/v1` or `/api/v2` is removed. |
| `FOG_TOKEN` | The API token, exactly as FOG showed it (`fog_...`) |
| `FOG_ALLOW_HTTP` | Optional. `1` allows an `http://` URL. Without it the server refuses to send the token in clear text. |
| `FOG_API` | Optional. `v1` or `v2`. Without it the server asks FOG when it starts. See [API version](#api-version). |
| `NODE_EXTRA_CA_CERTS` | Optional. A PEM file, when your FOG server's certificate comes from FOG's own CA. FOG publishes it at `https://<server>/fog/management/other/ca.cert.pem`. |

Claude Code:

```sh
claude mcp add fog \
  --env FOG_URL=https://fog.example.com/fog \
  --env FOG_TOKEN=fog_... \
  -- npx -y github:FOGProject/fog-mcp
```

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fog": {
      "command": "npx",
      "args": ["-y", "github:FOGProject/fog-mcp"],
      "env": {
        "FOG_URL": "https://fog.example.com/fog",
        "FOG_TOKEN": "fog_..."
      }
    }
  }
}
```

npm 12 refuses to install from GitHub unless you allow it (`EALLOWGIT`). With
npm 12, add `--allow-git=all` after `npx`.

The client config file holds the token. Keep it readable by you only.

### API version

When it starts, the server asks FOG for `/api/v2`. If FOG has it, the tools use
it. If FOG answers 404 and has `/api/v1`, the tools use that one. When FOG 1.8 is
not reachable at the start, the first call that reaches it changes the tools to
v1 and asks for the call again. Restart fog-mcp after you update FOG from 1.8 to
1.9. Set `FOG_API` to make the choice yourself.

The tools have the same names on both. On `/api/v1` these things differ from the
rest of this page:

- Resources and fields have their v1 names: `host` and `imageID`, not `hosts` and
  `imageId`. A plugin's resource has no `ext/` in its name.
- A list pages with `start` and `next_start`. In a filter `*` is a wildcard, and
  a list of values matches any of them. There is no `like`.
- `fog_resources` shows the operations and their permissions, not the fields.
  `fog_search` runs the search of the web interface, and takes no `field`.
- `fog_get` has `expand`. `fog_cancel_task` also cancels a scheduled task.
- A masked credential shows its length. The preview of a `fog_create` or a
  `fog_update` masks by field name, so the new value of a secret setting is shown.
- An error does not mask the credentials of the call. A 429 spends the
  `confirm_token`: ask for a new preview.
- The preview does not show the server or the request. An answer that holds a
  secret which FOG shows one time is masked, so make such a record in FOG itself.
- FOG 1.8.0 and 1.8.1 compare `If-Match` strongly. fog-mcp asks for answers
  without compression. If a proxy compresses them anyway and changes the `ETag`,
  an update or a delete answers 412.

## Tools

Task tools do one job each, in FOG's own terms:

| Tool | What it does |
|---|---|
| `fog_server_info` | The FOG version. Use it to check the connection. |
| `fog_find_host` | Find hosts by MAC, IPv4 address, or name. |
| `fog_host_summary` | One host with its image, groups, snapins, printers, inventory and current task. |
| `fog_list_images` | Images, with size, OS, and enabled and replication state. |
| `fog_storage_status` | Storage nodes: master, enabled, client slots, active tasks. |
| `fog_task_types` | Task types and their ids. |
| `fog_active_tasks` | Queued and running tasks, and active multicast sessions. |
| `fog_start_task` | Queue a task on a host or a group. Confirmed in two calls. |
| `fog_cancel_task` | Cancel the active task of a host, a group, or any other resource with a cancel action. Confirmed in two calls. |

Generic tools reach every resource FOG's API routes, plugins included. They read
the resources, fields, filters and sorts from the OpenAPI document your FOG
server serves (`/api/v2/openapi`, or `/api/v1/system/openapi`), so they hold no list of their own:

| Tool | What it does |
|---|---|
| `fog_resources` | The resource names, or one resource's operations, permissions, fields, filters and sorts. |
| `fog_list` | One page of rows, with filter, sort and fields. `next_cursor` names the next page. |
| `fog_get`, `fog_search`, `fog_count` | One record, a search in the name or another text field, a count. |
| `fog_create`, `fog_update` | Create a record; change named fields of one (PATCH). Confirmed in two calls. |
| `fog_delete` | Delete one record. Confirmed in two calls. |

A filter value is an equal test. For a wildcard use the `like` operator:
`{"name": {"like": "lab*"}}`. FOG has no filter that matches any value of a list:
make one call for each value.

Resources have their `/api/v2` names, for example `hosts` and `task-types`. A
plugin's resource is `ext/<name>`, for example `ext/subnet-groups`. Most `/api/v1`
names (`host`, `tasktype`) work too, where FOG's document links the two. For
any other name the answer lists the names that work.

## Safety

- **Two-call confirm.** Every tool that writes (`fog_start_task`,
  `fog_cancel_task`, `fog_create`, `fog_update`, `fog_delete`) changes nothing
  on the first call. It returns a preview, with the server and every field of the
  request it will send, and a `confirm_token`. A credential in it is masked. The action runs only on a second call with that token and the
  same arguments. A token works once and expires after five minutes. This check
  runs inside the server, so it holds even in a client that does not ask before
  each tool call.
- **Generic writes are confirmed too.** A generic create can make a scheduled
  deploy, a multicast session, or a file deletion, and an update can change
  a queued task. So `fog_create` and `fog_update` take the same confirm as
  `fog_start_task`, for every resource. A plugin resource gets the same check.
- **Read tools only read.** Every other tool sends only `GET` requests.
- **One action per confirm.** A confirmed task or create carries an
  `Idempotency-Key` made from the token. When the outcome is unknown (a
  network failure, a 5xx, a 429, or FOG still running the first request), the
  token stays valid. A retry with the same token sends the same key, so FOG
  answers it with its stored result instead of making a second task. Any other
  4xx refusal spends the token. After an unknown outcome of a cancel, or of a create
  that takes no key (a webhook, a boot PIN or an agent token on a FOG 1.9 Beta before
  1.9.0-beta.1897), the token is spent: ask for a new preview.
- **Updates and deletes apply to what the preview showed.** The preview reads
  the record's ETag, and the confirmed call sends it as `If-Match`. If the
  record changed after the preview, FOG refuses with 412, and nothing is
  overwritten or deleted. Call again without the token for a new preview. When FOG sends no
  ETag for a record, the preview says `guarded: false`, and an update of it is
  sent one time only.
- **Credentials stay out of the transcript.** Every field FOG's OpenAPI
  document marks as a credential (`format: password`, write-only or sensitive), a
  plugin's too, is replaced with a short hash, at any depth. A list of names such
  as `password` and `apiKey` is a floor under the marks, for a field that is not
  marked. An error masks the credentials of the call that it answers. The API
  token of this server is removed from every answer. If the server cannot read the OpenAPI document,
  it returns no data.
- **Known gap: the value of a setting.** The document cannot say which settings
  are a secret. An update of a secret setting is masked, because FOG hides the
  stored value. The preview of a `fog_create` on `settings` shows the value.
- **A secret that FOG shows one time** is the exception, because the call is
  useless without it. The preview says that the answer holds a secret. The
  confirmed call then puts that one field in the conversation. Every other
  credential in the answer stays masked.
- **No redirects.** The server does not follow a redirect, so the token never
  goes to another address.
- **Annotations.** Read tools are marked read-only and the write tools are
  marked destructive, so a client can ask before it calls them.

A deploy or a wipe erases the target disk the next time the machine network-boots.
Read the preview before you confirm.

## Develop

```sh
npm install
npm test                       # unit and tool tests, against a fake FOG built from captured answers
npm run test:live              # every v2 tool over stdio, against a scratch FOG 1.9; see test/live/live.test.js
npm run test:live:v1           # the v1 tools: a scratch FOG 1.8, or FOG 1.9 with FOG_API=v1
FOG_URL=... FOG_TOKEN=... node scripts/smoke.js <host-name>        # read-only, against a real server
FOG_URL=... FOG_TOKEN=... node scripts/live-confirm.js <host-id>   # LAB ONLY: queues and cancels a task
```

### The SDK

The v1 tools are in `src/v1/`, with their own small client. They get fixes only.
All requests on `/api/v2` go through the TypeScript SDK,
[`@fogproject/sdk`](https://www.npmjs.com/package/@fogproject/sdk). `package.json`
names one exact version, because the SDK is a preview and a new version can
change a name. To use a new version, run
`npm install --save-exact @fogproject/sdk@<version>`, then `npm test` and
`npm run test:live`.

## License

MIT. See [LICENSE](LICENSE).
