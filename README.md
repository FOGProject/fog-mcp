# fog-mcp

An [MCP](https://modelcontextprotocol.io) server for [FOG Project](https://fogproject.org).
It connects an AI assistant to your FOG server through the FOG REST API. The
assistant can be Claude Desktop, Claude Code, or any MCP client. It can find
hosts, check storage and tasks, and queue imaging tasks.

The server acts as one FOG user, through that user's API token. FOG applies the
user's roles and the token's scopes to every request, so the assistant can do
only what that user can do.

## Requirements

- FOG 1.9 or later. The server uses `/api/v2`, which is a preview: a name in it
  can still change. For FOG 1.8, see [FOG 1.8](#fog-18) below.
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

### FOG 1.8

FOG 1.8 has no `/api/v2`. Use fog-mcp 0.1.0 with it: write
`github:FOGProject/fog-mcp#2589d19` in place of `github:FOGProject/fog-mcp`.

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
server serves (`/api/v2/openapi`), so they hold no list of their own:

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
plugin's resource is `ext/<name>`, for example `ext/locations`. Most `/api/v1`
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
npm run test:live              # every tool over stdio, against a scratch FOG; see test/live/live.test.js
FOG_URL=... FOG_TOKEN=... node scripts/smoke.js <host-name>        # read-only, against a real server
FOG_URL=... FOG_TOKEN=... node scripts/live-confirm.js <host-id>   # LAB ONLY: queues and cancels a task
```

### The SDK in `vendor/`

All requests go through the TypeScript SDK, `@fogproject/sdk`. It is not on npm
yet, so `vendor/fogproject-sdk-0.1.0-preview.1.tgz` is a copy, built from
[FOGProject/fog-sdk](https://github.com/FOGProject/fog-sdk) commit
`15007a3a7a09b9d5633e2a59e6b41b87dc21e061` (branch `dev`). To rebuild it:

```sh
cd fog-sdk/typescript
git checkout <commit>
npm ci
npm pack
cp fogproject-sdk-*.tgz <fog-mcp>/vendor/
cd <fog-mcp> && npm install ./vendor/fogproject-sdk-<version>.tgz
```

Then write the new commit here. `bundleDependencies` and the empty `prepare`
script in `package.json` put the copy into an install from GitHub: without them
npm does not find it there.

When the SDK is on npm, its version replaces the copy: set the dependency to
that version, and remove `vendor/`, `bundleDependencies` and `prepare`.

## License

MIT. See [LICENSE](LICENSE).
