# fog-mcp

An [MCP](https://modelcontextprotocol.io) server for [FOG Project](https://fogproject.org).
It connects an AI assistant to your FOG server through the FOG REST API. The
assistant can be Claude Desktop, Claude Code, or any MCP client. It can find
hosts, check storage and tasks, and queue imaging tasks.

The server acts as one FOG user, through that user's API token. FOG applies the
user's roles and the token's scopes to every request, so the assistant can do
only what that user can do.

## Requirements

- FOG 1.8.0 or later. The server uses `/api/v1` and Bearer API tokens.
- Node.js 20 or later on the machine that runs the MCP client.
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

The server reads two settings from the environment:

| Variable | Value |
|---|---|
| `FOG_URL` | The FOG web root, for example `https://fog.example.com/fog` |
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

The client config file holds the token. Keep it readable by you only.

## Tools

Task tools do one job each, in FOG's own terms:

| Tool | What it does |
|---|---|
| `fog_server_info` | The FOG version. Use it to check the connection. |
| `fog_find_host` | Find hosts by MAC, IPv4 address, or name. |
| `fog_host_summary` | One host with its image, groups, snapins, printers and inventory. |
| `fog_list_images` | Images, with size, OS, and enabled and replication state. |
| `fog_storage_status` | Storage nodes: master, enabled, client slots, current load. |
| `fog_task_types` | Task types and their ids. |
| `fog_active_tasks` | Queued and running tasks, and active multicast sessions. |
| `fog_start_task` | Queue a task on a host or a group. Confirmed in two calls. |
| `fog_cancel_task` | Cancel the active task of a host, a group, a task, a multicast session, a scheduled task, or a snapin job or task. Confirmed in two calls. |

Generic tools reach every resource FOG's API routes, plugins included. They read
the resource list from FOG's OpenAPI document (`/api/v1/system/openapi`):

| Tool | What it does |
|---|---|
| `fog_resources` | The resource names, or one resource's operations and the permission each needs. |
| `fog_list` | One page of rows, with filter, sort and fields. `next_start` names the next page. |
| `fog_get`, `fog_search`, `fog_count` | One record, a search, a count. |
| `fog_create`, `fog_update` | Create a record; change named fields of one (PATCH). Confirmed in two calls. |
| `fog_delete` | Delete one record. Confirmed in two calls. |

## Safety

- **Two-call confirm.** Every tool that writes (`fog_start_task`,
  `fog_cancel_task`, `fog_create`, `fog_update`, `fog_delete`) changes nothing
  on the first call. It returns a preview and a `confirm_token`. The action runs
  only on a second call with that token and the same arguments. A token works
  once and expires after five minutes. This check runs inside the server, so it
  holds even in a client that does not ask before each tool call.
- **Generic writes are confirmed too.** A generic create can make a scheduled
  deploy, a multicast session, or a file delete entry, and an update can change
  a queued task. So `fog_create` and `fog_update` take the same confirm as
  `fog_start_task`, for every resource. A plugin resource gets the same check.
- **Read tools only read.** Every other tool sends only `GET` requests.
- **One action per confirm.** A confirmed task or create carries an
  `Idempotency-Key` made from the token. When the outcome is unknown (a
  network failure, a 5xx, or FOG still running the first request), the token
  stays valid. A retry with the same token sends the same key, so FOG answers
  it with its stored result instead of making a second task. Any other 4xx
  refusal spends the token. A cancel is never resent: on a host or a group it
  acts on whatever task is active then, which may be a new one. After an
  unknown cancel outcome, call `fog_cancel_task` again for a fresh preview.
- **Updates and deletes apply to what the preview showed.** The preview reads
  the record's ETag, and the confirmed call sends it as `If-Match`. If the
  record changed after the preview, FOG refuses with 412, and nothing is
  overwritten or deleted. Call the tool again for a fresh preview. A few
  resources (for example `webhook`) send no ETag. Their preview says
  `guarded: false`, and their update is never resent.
- **Credentials stay out of the transcript.** Every field FOG's OpenAPI
  document marks `x-fog-sensitive`, and every field named like a credential
  (`ADPass`, `pass`, `token`, ...), is replaced with its length and a short
  hash. FOG itself withholds these from API answers; this is a second layer.
  If the server cannot read the OpenAPI document, it returns no data.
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
FOG_URL=... FOG_TOKEN=... node scripts/smoke.js <host-name>        # read-only, against a real server
FOG_URL=... FOG_TOKEN=... node scripts/live-confirm.js <host-id>   # LAB ONLY: queues and cancels a task
```

## License

MIT. See [LICENSE](LICENSE).
