import { z } from "zod";
import { encodeFilter, FogError } from "./client.js";
import { shape, pick } from "./shape.js";
import { signature, TTL_MS } from "../confirm.js";
import { ifMatchTag } from "../etag.js";

const HOST_ROW = [
  "id", "name", "description", "ip", "primac", "imageID", "imagename", "groups",
  "pingstatustext", "lastcheckin", "deployed", "agentVersion", "pending",
];
const IMAGE_ROW = [
  "id", "name", "description", "osID", "imageTypeID", "size", "srvsize", "deployed",
  "isEnabled", "toReplicate", "protected", "path",
];
const NODE_ROW = [
  "id", "name", "ip", "storagegroupID", "storagegroupName", "isMaster", "isEnabled",
  "maxClients", "clientload", "path",
];
const TASK_ROW = [
  "id", "name", "hostID", "typeID", "type", "stateID", "pct", "dataCopied", "dataTotal",
  "timeElapsed", "timeRemaining", "createdTime", "createdBy",
];
const SESSION_ROW = ["id", "name", "image", "clients", "sessclients", "stateID", "percent", "starttime"];

// The task targets that FOG's POST /{target}/{id}/task accepts from this tool.
const TASK_TARGETS = ["host", "group"];
// The resources whose active task FOG cancels with DELETE /{r}/{id}/cancel.
const CANCEL_TARGETS = ["host", "group", "task", "multicastsession", "scheduledtask", "snapinjob", "snapintask"];

const MAC = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

function failure(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const DESTROY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const confirmArg = z.string().optional().describe(
  "Leave out on the first call: it changes nothing and returns a preview and a confirm_token. " +
  "Show the preview to the user. Call again with the same arguments and that token to act."
);

/**
 * Reads one list page by offset. Offset paging works with every sort;
 * FOG's keyset cursor refuses a sort on a nullable, enum or text column.
 */
/**
 * A copy with object keys sorted. FOG compares a repeated Idempotency-Key
 * against the raw request body, so a retry must send the same bytes even
 * when the caller lists the same fields in another order.
 */
function sortedKeys(value) {
  return JSON.parse(signature(value));
}

async function page(client, resource, { filter, sort, fields, limit = 50, start = 0 } = {}) {
  const query = { start, length: limit };
  if (filter && Object.keys(filter).length) query.filter = encodeFilter(filter);
  if (sort) query.sort = sort;
  if (fields && fields.length) query.fields = fields.join(",");
  const res = await client.request("GET", `/${resource}`, { query });
  const rows = res.data || [];
  // FOG sets links.next only when more rows follow.
  return { rows, next_start: res.links && res.links.next ? start + rows.length : null };
}

export function registerTools(server, { client, confirm, configErrors }) {
  const cache = {};
  /** The API token of this server is removed, whatever the text holds. */
  const noToken = (text) => (client.token ? text.replaceAll(client.token, "[redacted]") : text);

  /** A tool result: shaped, with FOG's own sensitive fields masked. */
  const maskedResult = async (data) => ({
    content: [{ type: "text", text: noToken(JSON.stringify(shape(data, await client.sensitiveNames()), null, 2)) }],
  });

  /**
   * Task type names by id, read once. Reading them needs task.view, which
   * a token that may only queue tasks can lack, so a refusal is not fatal
   * where a name is only a label.
   */
  const taskTypeNames = async () => {
    if (!cache.types) {
      const res = await client.request("GET", "/tasktype/names");
      cache.types = new Map((res.data || []).map((t) => [t.id, t.name]));
    }
    return cache.types;
  };

  /**
   * The two-call confirm. Without a token: build the preview, change
   * nothing, and issue a token bound to these arguments. With a token:
   * act only if the token is live and was issued for the same arguments.
   *
   * The token is spent before the action, so two calls with one token
   * cannot both act. When the outcome is unknown, the token is put back:
   * a network error, a timeout, a 5xx, or 409 idempotency.in_progress
   * (FOG still runs the first request). A retry with the same token then
   * repeats the same request: the same Idempotency-Key, so FOG answers a
   * task or a create with its stored result; the same If-Match, so FOG
   * refuses an update that already landed (412). A second delete gets
   * 404. A cancel is not resent: a host's or a group's cancel acts on
   * whatever task is active then, which may be a new one.
   *
   * preview(keep) may call keep(value) to save state for the action,
   * which act(idempotencyKey, kept) receives.
   *
   * retrySafe(kept) says whether resending is safe. When it is not, an
   * unknown outcome still spends the token: the next try needs a fresh
   * preview, which shows the state after whatever the first try did.
   */
  const confirmed = async (args, token, preview, act, retrySafe = () => true) => {
    const sig = signature(args);
    if (!token) {
      let kept = null;
      const shown = await preview((value) => { kept = value; });
      return maskedResult({ preview: shown, confirm_token: confirm.issue(sig, kept), expires_in_seconds: TTL_MS / 1000 });
    }
    const entry = confirm.consume(token, sig);
    if (!entry) {
      throw new Error("The confirm_token is unknown, used, expired, or was issued for other arguments. Call again without it for a new preview.");
    }
    try {
      return await maskedResult(await act(`fog-mcp-${token}`, entry.kept));
    } catch (e) {
      const unknown = !(e instanceof FogError) || e.status >= 500 || e.code === "idempotency.in_progress";
      if (e.status === 412) {
        throw new Error(`${e.message} The record is not the one the preview showed: it changed since, or an earlier attempt of this same call was saved. ` +
          "Call again without confirm_token to see the record as it is now.");
      }
      if (!unknown) throw e;
      if (!retrySafe(entry.kept)) {
        throw new Error(`${e.message} The outcome is unknown: FOG may or may not have acted. Check the current state; a new preview is needed to try again.`);
      }
      confirm.restore(token, entry);
      throw new Error(`${e.message} The outcome is unknown: FOG may or may not have acted. Check, or retry with the same confirm_token, which repeats the same request.`);
    }
  };

  /**
   * A record, and the tag that ties a write to it (see ifMatchTag).
   * identity: without compression no web server changes the ETag header.
   * /api/v1 strips W/ and -gzip or -br from If-Match before it compares, but FOG
   * 1.8.0 and 1.8.1 do not yet: there a changed tag never matches.
   */
  const readTagged = async (resource, id) => {
    const { data, etag } = await client.requestWithEtag("GET", `/${resource}/${id}`, { headers: { "Accept-Encoding": "identity" } });
    return { record: data, tag: ifMatchTag(data, etag) };
  };
  const ifMatch = (tag) => (tag ? { "If-Match": tag } : {});

  // Every tool answers with the configuration error until it is fixed,
  // so the client shows the cause instead of a startup crash.
  const tool = (name, def, handler) => server.registerTool(name, def, async (args) => {
    if (configErrors.length) return failure(`fog-mcp is not configured. ${configErrors.join(" ")}`);
    try {
      return await handler(args || {});
    } catch (e) {
      return failure(noToken(e.message));
    }
  });

  // ---- Task-shaped tools ----------------------------------------------

  tool("fog_server_info", {
    title: "FOG server info",
    description: "The FOG server's version and paging limits. Use it to check the connection.",
    inputSchema: {},
    annotations: READ,
  }, async () => {
    const info = await client.request("GET", "/system/info");
    return maskedResult({ url: client.apiBase, version: info.version, paging: info.paging && { maxRows: info.paging.maxRows } });
  });

  tool("fog_find_host", {
    title: "Find a host",
    description:
      "Find hosts by MAC address, IPv4 address, or name. A MAC (aa:bb:cc:dd:ee:ff) matches any of a host's MACs; " +
      "an IPv4 address matches the host's recorded IP; anything else is a name search. Returns short rows; " +
      "use fog_host_summary for one host's details.",
    inputSchema: {
      query: z.string().min(1).describe("A MAC address, an IPv4 address, or part of a host name"),
      limit: z.number().int().min(1).max(200).optional().describe("Most rows to return (default 20)"),
    },
    annotations: READ,
  }, async ({ query, limit = 20 }) => {
    const q = query.trim();
    let rows;
    if (MAC.test(q)) {
      const mac = q.toLowerCase().replace(/-/g, ":");
      const macs = await page(client, "macaddressassociation", { filter: { mac }, limit });
      const ids = [...new Set(macs.rows.map((m) => m.hostID))];
      rows = ids.length ? (await page(client, "host", { filter: { id: ids }, limit })).rows : [];
    } else if (IPV4.test(q)) {
      rows = (await page(client, "host", { filter: { ip: q }, limit })).rows;
    } else {
      const res = await client.request("GET", `/host/search/${encodeURIComponent(q)}`, { query: { start: 0, length: limit } });
      rows = res.data || [];
    }
    return maskedResult({ matched: rows.length, hosts: pick(rows, HOST_ROW) });
  });

  tool("fog_host_summary", {
    title: "Host summary",
    description: "One host with its image, groups, snapins, printers, MACs, inventory and current task.",
    inputSchema: { id: z.number().int().positive().describe("Host id (from fog_find_host)") },
    annotations: READ,
  }, async ({ id }) => maskedResult(await client.request("GET", `/host/${id}`, { query: { expand: "image,snapins,groups,printers" } })));

  tool("fog_list_images", {
    title: "List images",
    description: "Images defined in FOG, with size, OS, and whether each is enabled and replicated.",
    inputSchema: {
      limit: z.number().int().min(1).max(500).optional().describe("Most rows to return (default 100)"),
      start: z.number().int().min(0).optional().describe("next_start from the previous page"),
    },
    annotations: READ,
  }, async ({ limit = 100, start = 0 }) => {
    const res = await page(client, "image", { limit, start });
    return maskedResult({ images: pick(res.rows, IMAGE_ROW), next_start: res.next_start });
  });

  tool("fog_storage_status", {
    title: "Storage status",
    description: "Storage nodes and their groups: master node, enabled state, client slots and current load.",
    inputSchema: {},
    annotations: READ,
  }, async () => {
    const nodes = await page(client, "storagenode", { limit: 500 });
    return maskedResult({ nodes: pick(nodes.rows, NODE_ROW), more: nodes.next_start !== null });
  });

  tool("fog_task_types", {
    title: "Task types",
    description: "Task types FOG can queue (Deploy, Capture, Wake-Up, Hardware Inventory, ...), with ids, for fog_start_task.",
    inputSchema: {},
    annotations: READ,
  }, async () => {
    const res = await page(client, "tasktype", { limit: 200, fields: ["name", "description", "access", "isAdvanced"] });
    return maskedResult({ taskTypes: res.rows });
  });

  tool("fog_active_tasks", {
    title: "Active tasks",
    description: "Tasks that are queued or running, and active multicast sessions.",
    inputSchema: {},
    annotations: READ,
  }, async () => {
    // The type name is only a label here; a token without task.view on
    // tasktype still gets the tasks, with typeID alone.
    const types = await taskTypeNames().catch(() => new Map());
    const tasks = await client.request("GET", "/task/current", { query: { start: 0, length: 500 } });
    const sessions = await client.request("GET", "/multicastsession/current", { query: { start: 0, length: 200 } });
    const rows = (tasks.data || []).map((t) => ({ ...t, type: types.get(t.typeID) }));
    return maskedResult({ tasks: pick(rows, TASK_ROW), multicastSessions: pick(sessions.data || [], SESSION_ROW) });
  });

  tool("fog_start_task", {
    title: "Start a task",
    description:
      "Queue a task (deploy, capture, wake-up, inventory, wipe, ...) on a host or a group. A deploy or a wipe " +
      "erases the target disk the next time the machine boots. Two calls: the first returns a preview and a " +
      "confirm_token and changes nothing; the second, with the token, queues the task. FOG checks the token " +
      "owner's host.task or group.task permission and the tasktype permission.",
    inputSchema: {
      target: z.enum(TASK_TARGETS).describe("host or group"),
      id: z.number().int().positive().describe("Host or group id"),
      task_type: z.union([z.number().int().positive(), z.string().min(1)])
        .describe("Task type id, or its exact name (see fog_task_types). A name needs the task.view permission to resolve."),
      options: z.object({
        shutdown: z.boolean().optional().describe("Power off when the task ends"),
        wol: z.boolean().optional().describe("Send wake-on-LAN"),
        deploySnapins: z.union([z.boolean(), z.number().int()]).optional()
          .describe("Deploy only: true for all snapins, a snapin id for one, false for none"),
        debug: z.boolean().optional(),
        imageID: z.number().int().positive().optional().describe("Group only: the image to deploy"),
        conflicts: z.enum(["replace", "exclude"]).optional()
          .describe("Group only: replace cancels members' queued tasks; exclude skips those members"),
        splitByStorageGroup: z.boolean().optional().describe("Group Multi-Cast only"),
      }).strict().optional(),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ target, id, task_type: given, options = {}, confirm_token }) => {
    // A model often sends an id as a string ("12"); read it as the id.
    const task_type = typeof given === "string" && /^\d+$/.test(given.trim()) ? Number(given) : given;
    let types = null;
    try {
      types = await taskTypeNames();
    } catch (e) {
      // A numeric id does not need the names; FOG checks the id itself.
      if (typeof task_type !== "number") {
        throw new Error(`Resolving the task type name "${task_type}" failed (${e.message}). Pass the numeric task type id instead.`);
      }
    }
    let typeID = typeof task_type === "number" ? task_type : null;
    if (typeID === null) {
      const want = task_type.trim().toLowerCase();
      for (const [tid, name] of types) if (String(name).toLowerCase() === want) typeID = tid;
      if (typeID === null) throw new Error(`No task type is named "${task_type}". Call fog_task_types.`);
    }
    if (types && !types.has(typeID)) throw new Error(`No task type has id ${typeID}. Call fog_task_types.`);
    const label = types ? `"${types.get(typeID)}" (task type ${typeID})` : `task type ${typeID}`;

    return confirmed({ tool: "start_task", target, id, typeID, options }, confirm_token, async () => {
      const rec = await client.request("GET", `/${target}/${id}`);
      return {
        action: `Queue ${label} on ${target} ${id} "${rec.name}"`,
        target: target === "host"
          ? { id: rec.id, name: rec.name, image: rec.imagename ?? null, primac: rec.primac ?? null }
          : { id: rec.id, name: rec.name, hostcount: rec.hostcount ?? null },
        options,
      };
    }, async (idempotencyKey) => {
      const result = await client.request("POST", `/${target}/${id}/task`, {
        body: sortedKeys({ taskTypeID: typeID, ...options }),
        headers: { "Idempotency-Key": idempotencyKey },
      });
      return { queued: true, result };
    });
  });

  tool("fog_cancel_task", {
    title: "Cancel a task",
    description:
      "Cancel the queued or running task of a host, a group, a task, a multicast session, a scheduled task, " +
      "or a snapin job/task. Two calls: the first returns a preview and a confirm_token; the second cancels.",
    inputSchema: {
      target: z.enum(CANCEL_TARGETS),
      id: z.number().int().positive(),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ target, id, confirm_token }) => {
    await client.operation(target, "DELETE", "/{r}/{id}/cancel");
    return confirmed({ tool: "cancel_task", target, id }, confirm_token, async () => {
      const rec = await client.request("GET", `/${target}/${id}`);
      return { action: `Cancel the active task of ${target} ${id} "${rec.name ?? ""}"` };
    }, async () => {
      await client.request("DELETE", `/${target}/${id}/cancel`);
      return { canceled: true, target, id };
    }, () => false);
  });

  // ---- Generic tools, driven by FOG's OpenAPI document -----------------

  tool("fog_resources", {
    title: "FOG resources",
    description:
      "Without arguments: every resource FOG's API routes, plugins included. With a resource: its operations " +
      "and the FOG permission each needs. Use it to find the name for fog_list, fog_get and the other generic tools.",
    inputSchema: { resource: z.string().optional() },
    annotations: READ,
  }, async ({ resource }) => {
    if (!resource) return maskedResult({ resources: [...(await client.catalog()).keys()].sort() });
    const ops = await client.operations(resource);
    return maskedResult({ resource, operations: ops.map((o) => `${o.method} ${o.path}${o.permission ? ` [${o.permission}]` : ""} ${o.summary}`) });
  });

  const filterArg = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]))
    .optional()
    .describe(
      'Field = value pairs, ANDed: {"name":"lab-01","imageID":[3,4]}. An array, or a comma inside a value, ' +
      "matches any of the parts. * in a value is a wildcard. true and false match the flag values 1 and 0."
    );

  tool("fog_list", {
    title: "List a resource",
    description: "One page of any resource's rows, with optional filter, sort and field list.",
    inputSchema: {
      resource: z.string().describe("A name from fog_resources, e.g. host, image, snapin"),
      filter: filterArg,
      sort: z.string().optional().describe("Fields joined by commas; - before a field sorts descending"),
      fields: z.array(z.string()).optional().describe("Keep only these stored fields"),
      limit: z.number().int().min(1).max(500).optional().describe("Rows per page (default 50)"),
      start: z.number().int().min(0).optional().describe("next_start from the previous page"),
    },
    annotations: READ,
  }, async ({ resource, ...rest }) => {
    await client.operation(resource, "GET", "/{r}");
    return maskedResult(await page(client, resource, rest));
  });

  tool("fog_get", {
    title: "Get a record",
    description: "One record of any resource by id.",
    inputSchema: {
      resource: z.string(),
      id: z.number().int().positive(),
      expand: z.string().optional().describe("Host only: image, snapins, printers, groups, modules, or all"),
    },
    annotations: READ,
  }, async ({ resource, id, expand }) => {
    await client.operation(resource, "GET", "/{r}/{id}");
    return maskedResult(await client.request("GET", `/${resource}/${id}`, { query: { expand } }));
  });

  tool("fog_search", {
    title: "Search a resource",
    description: "Search any resource by a term, the same search the FOG web UI runs.",
    inputSchema: {
      resource: z.string(),
      term: z.string().min(1),
      limit: z.number().int().min(1).max(500).optional().describe("Most rows to return (default 50)"),
    },
    annotations: READ,
  }, async ({ resource, term, limit = 50 }) => {
    await client.operation(resource, "GET", "/{r}/search/{item}");
    const res = await client.request("GET", `/${resource}/search/${encodeURIComponent(term)}`, { query: { start: 0, length: limit } });
    return maskedResult({ rows: res.data || [] });
  });

  tool("fog_count", {
    title: "Count a resource",
    description: "How many rows of a resource match a filter.",
    inputSchema: { resource: z.string(), filter: filterArg },
    annotations: READ,
  }, async ({ resource, filter }) => {
    await client.operation(resource, "GET", "/{r}/count");
    const query = filter && Object.keys(filter).length ? { filter: encodeFilter(filter) } : {};
    return maskedResult(await client.request("GET", `/${resource}/count`, { query }));
  });

  tool("fog_create", {
    title: "Create a record",
    // Confirmed like a task: a generic create reaches every resource FOG
    // routes, and some of them start work on machines (a task, a scheduled
    // deploy, a multicast session, a file delete queue entry). A list of
    // such resources would miss the next one a plugin adds.
    description:
      "Create a record of any resource. Two calls: the first returns a preview and a confirm_token and " +
      "changes nothing; the second creates. Some resources start work on machines (task, scheduledtask, " +
      "multicastsession): prefer fog_start_task to queue a task.",
    inputSchema: { resource: z.string(), fields: z.record(z.string(), z.unknown()), confirm_token: confirmArg },
    annotations: DESTROY,
  }, async ({ resource, fields, confirm_token }) => {
    await client.operation(resource, "POST", "/{r}");
    return confirmed({ tool: "create", resource, fields }, confirm_token,
      async () => ({ action: `Create a ${resource}`, fields }),
      async (idempotencyKey) => ({
        created: await client.request("POST", `/${resource}`, { body: sortedKeys(fields), headers: { "Idempotency-Key": idempotencyKey } }),
      }));
  });

  tool("fog_update", {
    title: "Update a record",
    // Confirmed for the same reason as fog_create: a PATCH can change a
    // queued task or a schedule, which acts on machines later.
    description:
      "Change named fields of one record (PATCH); fields you leave out keep their values. Two calls: the first " +
      "returns each field's current and new value and a confirm_token; the second updates.",
    inputSchema: {
      resource: z.string(),
      id: z.number().int().positive(),
      fields: z.record(z.string(), z.unknown()),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ resource, id, fields, confirm_token }) => {
    await client.operation(resource, "PATCH", "/{r}/{id}");
    return confirmed({ tool: "update", resource, id, fields }, confirm_token, async (keep) => {
      const { record: rec, tag } = await readTagged(resource, id);
      // The PATCH applies only to the record the preview showed. A change
      // by someone else since, or a retry after a PATCH that landed, gets
      // FOG's 412 instead of a silent overwrite.
      keep(tag);
      const changes = Object.fromEntries(Object.keys(fields).map((k) => [k, { from: rec[k] ?? null, to: fields[k] }]));
      const shown = { action: `Update ${resource} ${id} "${rec.name ?? ""}"`, changes, guarded: Boolean(tag) };
      if (!tag) {
        shown.warning = `FOG sent no ETag for this ${resource}, so the update is not tied to this preview: a change made after it would be overwritten.`;
      }
      return shown;
    }, async (_key, tag) => ({
      updated: await client.request("PATCH", `/${resource}/${id}`, { body: fields, headers: ifMatch(tag) }),
    }), (tag) => Boolean(tag));
  });

  tool("fog_delete", {
    title: "Delete a record",
    description: "Delete one record of any resource. Two calls: the first returns the record and a confirm_token; the second deletes.",
    inputSchema: { resource: z.string(), id: z.number().int().positive(), confirm_token: confirmArg },
    annotations: DESTROY,
  }, async ({ resource, id, confirm_token }) => {
    await client.operation(resource, "DELETE", "/{r}/{id}");
    return confirmed({ tool: "delete", resource, id }, confirm_token, async (keep) => {
      const { record, tag } = await readTagged(resource, id);
      // The DELETE removes only the record the preview showed: FOG answers
      // 412 when someone changed it since.
      keep(tag);
      const shown = { action: `Delete ${resource} ${id}`, record, guarded: Boolean(tag) };
      if (!tag) {
        shown.warning = `FOG sent no ETag for this ${resource}, so the delete is not tied to this preview: it also removes a change made after it.`;
      }
      return shown;
    }, async (_key, tag) => {
      await client.request("DELETE", `/${resource}/${id}`, { headers: ifMatch(tag) });
      return { deleted: true, resource, id };
    });
  });
}
