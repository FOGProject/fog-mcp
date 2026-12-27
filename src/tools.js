import { z } from "zod";
import { FogError, FogNotFoundError, FogPermissionError, FogValidationError } from "@fogproject/sdk";
import { describe, outcomeUnknown } from "./errors.js";
import { Note, hide, pick, secretValues, shape } from "./shape.js";
import { signature, TTL_MS } from "./confirm.js";
import { ifMatchTag } from "./etag.js";
import { NoV2Error } from "./catalog.js";

const HOST_ROW = [
  "id", "name", "description", "ip", "macs", "imageId", "groupIds",
  "pingStatus", "lastCheckin", "deployed", "agentVersion", "pending",
];
const IMAGE_ROW = [
  "id", "name", "description", "osId", "imageTypeId", "size", "srvSize", "deployed",
  "isEnabled", "toReplicate", "protected", "path",
];
const NODE_ROW = [
  "id", "name", "ip", "storageGroupId", "storageGroupName", "isMaster", "isEnabled",
  "maxClients", "activeTasks", "path",
];
const TASK_ROW = [
  "id", "name", "hostId", "typeId", "type", "stateId", "imageId", "storageNodeId", "percent", "dataCopied", "dataTotal",
  "timeElapsed", "timeRemaining", "createdTime", "createdBy",
];
const SESSION_ROW = ["id", "name", "image", "clients", "sessClients", "stateId", "percent", "startTime"];

// FOG's task states 1 to 3 are Queued, Checked In and In-Progress. Every
// later one is final.
const ACTIVE = { stateId: { lte: 3 } };
// Most related records of one kind that a host summary names.
const RELATED = 20;

const MAC = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const DESTROY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const confirmArg = z.string().optional().describe(
  "Leave out on the first call: it changes nothing and returns a preview and a confirm_token. " +
  "Show the preview to the user. Call again with the same arguments and that token to act."
);
const resourceArg = z.string().describe("A name from fog_resources, e.g. hosts, images, snapins, ext/<plugin resource>");

/**
 * A copy with object keys sorted. FOG compares a repeated Idempotency-Key
 * against the raw request body, so a retry must send the same bytes even
 * when the caller lists the same fields in another order.
 */
function sortedKeys(value) {
  return JSON.parse(signature(value));
}

/**
 * Registers the tools, and returns a function that removes them. useV1() is
 * called when FOG has no /api/v2: true when it put the v1 tools in their place.
 */
export function registerTools(server, { fog, catalog, confirm, configErrors, url, token, callMs, useV1 = async () => false }) {
  const registered = [];

  /**
   * A tool result: shaped, with the fields FOG never returns masked.
   * `marks` is for data that comes from one resource (see around()). Without
   * it, a name that is a credential in any resource is masked.
   * The API token of this server is removed whatever the result holds.
   */
  const result = (data, marks = catalog.marks()) => {
    const text = JSON.stringify(shape(data, marks), null, 2);
    return { content: [{ type: "text", text: text.replaceAll(token, "[redacted]") }] };
  };

  /** The marks of a result that holds records of this schema, by the names the tools give them. */
  const around = (record) => catalog.marks({
    properties: {
      preview: { properties: { record, request: { properties: { body: record } } } },
      record, created: record, updated: record, rows: { items: record },
    },
  });
  const failure = (message) => ({
    content: [{ type: "text", text: `Error: ${token ? message.replaceAll(token, "[redacted]") : message}` }],
    isError: true,
  });

  /** One page of a resource. */
  const page = async (resource, query, options) =>
    (await fog.resource(resource).list(query, options).byPage().next()).value;

  /** Task type names by id. The list has under 50 types. */
  const taskTypeNames = async (options) =>
    new Map((await page("/task-types", { fields: ["name"], limit: 500 }, options)).data.map((t) => [t.id, t.name]));

  /** Records of a resource by id, with their names. One that cannot be read keeps its id and says why. */
  const named = async (resource, ids, options) => {
    const shown = await Promise.all(ids.slice(0, RELATED).map((id) =>
      fog.resource(resource).get(id, { ...options, fields: ["name"] }).then((r) => r.data, (e) => {
        options.signal?.throwIfAborted();
        return { id, error: e.code || e.name };
      })));
    return [...shown, ...ids.slice(RELATED).map((id) => ({ id }))];
  };

  /**
   * The two-call confirm. Without a token: build the preview, change
   * nothing, and issue a token bound to these arguments. With a token:
   * act only if the token is live and was issued for the same arguments.
   *
   * The token is spent before the action, so two calls with one token
   * cannot both act. When the outcome is unknown (outcomeUnknown), the
   * token is put back. A retry with the same token then repeats the same
   * request: the same Idempotency-Key, so FOG answers a task or a create
   * with its stored result; the same If-Match, so FOG refuses an update
   * that already landed (412). A second delete gets 404. A cancel is not
   * resent: a host's or a group's cancel acts on whatever task is active
   * then, which may be a new one.
   *
   * op is the operation that act() calls. preview(keep) may call
   * keep(value) to save state for the action, which act(key, kept) gets.
   * key is the Idempotency-Key, or false when FOG takes none on this
   * operation: such a call is never resent.
   *
   * retrySafe(kept) says whether resending is safe. When it is not, an
   * unknown outcome still spends the token: the next try needs a fresh
   * preview, which shows the state after whatever the first try did.
   */
  const confirmed = async (args, confirmToken, op, preview, act, retrySafe = () => true) => {
    const sig = signature(args);
    if (!confirmToken) {
      let kept;
      const shown = await preview((value) => { kept = value; });
      if (op.description) shown.effect = op.description;
      if (op.once.length) {
        shown.notice = "The answer holds a secret that FOG shows one time. A confirmed call puts it in this conversation.";
      }
      const answer = { preview: { server: url, ...shown }, confirm_token: confirm.issue(sig, kept), expires_in_seconds: TTL_MS / 1000 };
      return result(answer, around(op.record));
    }
    const entry = confirm.consume(confirmToken, sig);
    if (!entry) {
      throw new Error("The confirm_token is unknown, used, expired, or was issued for other arguments. Call again without it for a new preview.");
    }
    const unkeyed = op.method === "POST" && !op.keyed;
    try {
      return result(await act(unkeyed ? false : `fog-mcp-${confirmToken}`, entry.kept), around(op.record));
    } catch (e) {
      if (!outcomeUnknown(e)) throw e;
      if (unkeyed || !retrySafe(entry.kept)) {
        throw new Error(`${describe(e, url)} The outcome is unknown: FOG may or may not have acted. Check the current state; a new preview is needed to try again.`);
      }
      confirm.restore(confirmToken, entry);
      throw new Error(`${describe(e, url)} The outcome is unknown: FOG may or may not have acted. Check, or retry with the same confirm_token, which repeats the same request.`);
    }
  };

  /** A record, and the tag that ties a write to it. The SDK's own etag is the header only. */
  const readTagged = async (resource, id, options) => {
    const { data, etag } = await fog.resource(resource.path).get(id, options);
    return { record: data, tag: ifMatchTag(data, etag) };
  };

  /** The path of an operation, with the id of the record when it acts on one. */
  const pathOf = (op, id) => op.path.replace("{id}", id);

  /** What a confirmed call sends, for the preview. */
  const request = (op, id, body, etag) => ({
    method: op.method,
    path: `/api/v2${pathOf(op, id)}`,
    ...(body === undefined ? {} : { body }),
    ...(etag ? { if_match: etag } : {}),
  });

  /** A created record, with the secret that FOG shows one time in clear. The SDK gives that field only to toJSON(). */
  const issued = (op, data) => {
    if (!data || !op.once.length) return data;
    const record = JSON.parse(JSON.stringify(data));
    for (const name of op.once) if (name in record) record[name] = new Note(record[name]);
    return record;
  };

  /** Adds what a preview without an ETag cannot promise. */
  const guard = (shown, etag, name) => {
    shown.guarded = Boolean(etag);
    if (!etag) {
      shown.warning = `FOG sent no ETag for this record of ${name}, so the call is not tied to this preview: it also applies to a change made after it.`;
    }
    return shown;
  };

  // Every tool answers with the configuration error until it is fixed,
  // so the client shows the cause instead of a startup crash. Every tool
  // needs FOG's document, so a server without /api/v2 gets one message.
  const tool = (name, def, handler) => registered.push(server.registerTool(name, def, async (args, { signal } = {}) => {
    if (configErrors.length) return failure(`fog-mcp is not configured. ${configErrors.join(" ")}`);
    // Ends the call when the client cancels it, and before the client gives up on it.
    const stop = new AbortController();
    const cancel = () => stop.abort(signal.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => stop.abort(new Error(
      `FOG did not finish this call in ${callMs / 1000} s, so it was stopped. The server is ${url}.`)), callMs);
    const options = { signal: stop.signal };
    try {
      try {
        await catalog.load(options);
      } catch (e) {
        if (e instanceof NoV2Error && await useV1()) {
          return failure("This is FOG 1.8, which did not say so when fog-mcp started. Nothing was done. The tools are now the ones " +
            "for /api/v1, with other arguments: read the tool list again, or restart fog-mcp. Then repeat the call.");
        }
        return failure(e instanceof FogError ? `Cannot read FOG's OpenAPI document, so no data is returned. ${describe(e, url)}` : e.message);
      }
      return await handler(args || {}, options);
    } catch (e) {
      return failure(hide(describe(e, url), secretValues(args || {}, catalog.inErrors)));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }));

  // ---- Task-shaped tools ----------------------------------------------

  tool("fog_server_info", {
    title: "FOG server info",
    description: "The FOG server's version and paging limits. Use it to check the connection.",
    inputSchema: {},
    annotations: READ,
  }, async (_args, options) => {
    const { data } = await fog.request("GET", "/server-information", options);
    return result({ url: `${url}/api/v2`, ...data, paging: { maxRows: catalog.maxLimit } });
  });

  tool("fog_find_host", {
    title: "Find a host",
    description:
      "Find hosts by MAC address, IPv4 address, or name. A MAC (aa:bb:cc:dd:ee:ff) matches any of a host's MACs; " +
      "an IPv4 address matches the host's recorded IP; anything else matches a part of the name. Returns short rows; " +
      "use fog_host_summary for one host's details.",
    inputSchema: {
      query: z.string().min(1).describe("A MAC address, an IPv4 address, or part of a host name"),
      limit: z.number().int().min(1).max(200).optional().describe("Most rows to return (default 20)"),
    },
    annotations: READ,
  }, async ({ query, limit = 20 }, options) => {
    const q = query.trim();
    let rows;
    if (MAC.test(q)) {
      const mac = q.toLowerCase().replace(/-/g, ":");
      const macs = await page("/mac-address-associations", { filter: { mac }, limit }, options);
      const ids = [...new Set(macs.data.map((m) => m.hostId).filter(Boolean))];
      // The MAC can belong to a host that is deleted, or that this user may
      // not see. FOG answers 404 for both.
      const hosts = await Promise.all(ids.map((id) => fog.resource("/hosts").get(id, options).then((r) => r.data, (e) => {
        if (e instanceof FogNotFoundError) return null;
        throw e;
      })));
      rows = hosts.filter(Boolean);
    } else {
      const filter = IPV4.test(q) ? { ip: q } : { name: { like: `*${q}*` } };
      rows = (await page("/hosts", { filter, limit }, options)).data;
    }
    return result({ matched: rows.length, hosts: pick(rows, HOST_ROW) });
  });

  tool("fog_host_summary", {
    title: "Host summary",
    description: "One host with its image, groups, snapins, printers, MACs, inventory and current task.",
    inputSchema: { id: z.number().int().positive().describe("Host id (from fog_find_host)") },
    annotations: READ,
  }, async ({ id }, options) => {
    const { data: host } = await fog.resource("/hosts").get(id, options);
    // A token that may not read one of these still gets the host.
    const first = (resource, filter) => page(resource, { filter: { hostId: id, ...filter }, limit: 1 }, options)
      .then((p) => p.data[0] ?? null, (e) => {
        if (e instanceof FogPermissionError) return { error: e.code };
        throw e;
      });
    const [image, groups, snapins, printers, inventory, task] = await Promise.all([
      named("/images", host.imageId ? [host.imageId] : [], options),
      named("/groups", host.groupIds || [], options),
      named("/snapins", host.snapinIds || [], options),
      named("/printers", host.printerIds || [], options),
      first("/inventories"),
      first("/tasks", ACTIVE),
    ]);
    return result({ ...host, image: image[0] ?? null, groups, snapins, printers, inventory, task });
  });

  tool("fog_list_images", {
    title: "List images",
    description: "Images defined in FOG, with size, OS, and whether each is enabled and replicated.",
    inputSchema: {
      limit: z.number().int().min(1).max(500).optional().describe("Most rows to return (default 100)"),
      cursor: z.string().optional().describe("next_cursor from the previous page"),
    },
    annotations: READ,
  }, async ({ limit = 100, cursor }, options) => {
    const { data, total, nextCursor } = await page("/images", { limit, cursor }, options);
    return result({ images: pick(data, IMAGE_ROW), total, next_cursor: nextCursor });
  });

  tool("fog_storage_status", {
    title: "Storage status",
    description:
      "Storage nodes and their groups: master node, enabled state, client slots (maxClients) and the queued and " +
      "running tasks that name the node (activeTasks).",
    inputSchema: {},
    annotations: READ,
  }, async (_args, options) => {
    // The group name and the task count are extras: a token that may not
    // read them still gets the nodes.
    const extra = (read) => read.catch((e) => {
      if (e instanceof FogPermissionError) return null;
      throw e;
    });
    const [nodes, groups, tasks] = await Promise.all([
      page("/storage-nodes", { limit: 500 }, options),
      extra(page("/storage-groups", { fields: ["name"], limit: 500 }, options)),
      extra(page("/tasks", { filter: ACTIVE, fields: ["storageNodeId"], limit: 500 }, options)),
    ]);
    const names = new Map(groups?.data.map((g) => [g.id, g.name]));
    const rows = nodes.data.map((node) => ({
      ...node,
      storageGroupName: names.get(node.storageGroupId),
      // More active tasks than one page holds: no count is better than a wrong one.
      ...(tasks && !tasks.nextCursor ? { activeTasks: tasks.data.filter((t) => t.storageNodeId === node.id).length } : {}),
    }));
    return result({ nodes: pick(rows, NODE_ROW), more: nodes.nextCursor !== null });
  });

  tool("fog_task_types", {
    title: "Task types",
    description: "Task types FOG can queue (Deploy, Capture, Wake-Up, Hardware Inventory, ...), with ids, for fog_start_task.",
    inputSchema: {},
    annotations: READ,
  }, async (_args, options) => {
    const types = await page("/task-types", { fields: ["name", "description", "access", "isAdvanced"], limit: 500 }, options);
    return result({ taskTypes: types.data });
  });

  tool("fog_active_tasks", {
    title: "Active tasks",
    description: "Tasks that are queued or running, and active multicast sessions.",
    inputSchema: {},
    annotations: READ,
  }, async (_args, options) => {
    const [types, tasks, sessions] = await Promise.all([
      // The names are only labels: without them a task keeps its typeId.
      taskTypeNames(options).catch(() => new Map()),
      page("/tasks", { filter: ACTIVE, limit: 500 }, options),
      page("/multicast-sessions", { filter: ACTIVE, limit: 200 }, options),
    ]);
    const rows = tasks.data.map((t) => ({ ...t, type: types.get(t.typeId) }));
    return result({
      tasks: pick(rows, TASK_ROW),
      multicastSessions: pick(sessions.data, SESSION_ROW),
      more: tasks.nextCursor !== null || sessions.nextCursor !== null,
    });
  });

  tool("fog_start_task", {
    title: "Start a task",
    description:
      "Queue a task (deploy, capture, wake-up, inventory, wipe, ...) on a host or a group. A deploy or a wipe " +
      "erases the target disk the next time the machine boots. Two calls: the first returns a preview and a " +
      "confirm_token and changes nothing; the second, with the token, queues the task. FOG checks the token " +
      "owner's host.task or group.task permission and the tasktype permission.",
    inputSchema: {
      target: z.string().describe("hosts or groups"),
      id: z.number().int().positive().describe("Host or group id"),
      task_type: z.union([z.number().int().positive(), z.string().min(1)])
        .describe("Task type id, or its exact name (see fog_task_types). A name needs the task.view permission to resolve."),
      options: z.object({
        shutdown: z.boolean().optional().describe("Power off when the task ends"),
        wol: z.boolean().optional().describe("Send wake-on-LAN"),
        deploySnapins: z.union([z.boolean(), z.number().int()]).optional()
          .describe("Deploy only: true for all snapins, a snapin id for one, false for none"),
        debug: z.boolean().optional(),
        imageId: z.number().int().positive().optional().describe("Group only: the image to deploy"),
        conflicts: z.enum(["replace", "exclude"]).optional()
          .describe("Group only: replace cancels members' queued tasks; exclude skips those members"),
        splitByStorageGroup: z.boolean().optional().describe("Group Multi-Cast only"),
      }).strict().optional(),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ target, id, task_type: given, options: taskOptions = {}, confirm_token }, options) => {
    const resource = await catalog.resource(target, options);
    const op = catalog.action(resource, /^tasks$/, "start a task");
    // A model often sends an id as a string ("12"); read it as the id.
    const task_type = typeof given === "string" && /^\d+$/.test(given.trim()) ? Number(given) : given;
    let types = null;
    try {
      types = await taskTypeNames(options);
    } catch (e) {
      // A numeric id does not need the names; FOG checks the id itself.
      if (typeof task_type !== "number") {
        throw new Error(`Resolving the task type name "${task_type}" failed (${describe(e, url)}). Pass the numeric task type id instead.`);
      }
    }
    let typeId = typeof task_type === "number" ? task_type : null;
    if (typeId === null) {
      const want = task_type.trim().toLowerCase();
      for (const [tid, name] of types) if (String(name).toLowerCase() === want) typeId = tid;
      if (typeId === null) throw new Error(`No task type is named "${task_type}". Call fog_task_types.`);
    }
    if (types && !types.has(typeId)) throw new Error(`No task type has id ${typeId}. Call fog_task_types.`);
    const label = types ? `"${types.get(typeId)}" (task type ${typeId})` : `task type ${typeId}`;
    const body = sortedKeys({ taskTypeId: typeId, ...taskOptions });

    return confirmed({ tool: "start_task", target: resource.name, id, body }, confirm_token, op, async () => {
      const { data: rec } = await fog.resource(resource.path).get(id, options);
      return {
        action: `Queue ${label} on ${resource.name} ${id} "${rec.name}"`,
        target: rec.hostIds
          ? { id: rec.id, name: rec.name, hostCount: rec.hostIds.length }
          : { id: rec.id, name: rec.name, imageId: rec.imageId ?? null, macs: rec.macs },
        request: request(op, id, body),
      };
    }, async (idempotencyKey) => {
      const { data, status } = await fog.request(op.method, pathOf(op, id), { ...options, body, idempotencyKey });
      // A 200 made no new task: FOG kept one that was queued already.
      return { queued: status === 201, ...(status === 201 ? {} : { note: "FOG made no new task: one was queued already, or none was needed." }), result: data };
    });
  });

  tool("fog_cancel_task", {
    title: "Cancel a task",
    description:
      "Cancel the queued or running task of a host, a group, a task, a multicast session, a snapin job, a snapin task " +
      "or a queued file deletion. Two calls: the first returns a preview and a confirm_token; the second cancels.",
    inputSchema: {
      target: z.string().describe("hosts, groups, tasks, multicast-sessions, snapin-jobs, snapin-tasks, or any resource with a cancel action"),
      id: z.number().int().positive(),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ target, id, confirm_token }, options) => {
    const resource = await catalog.resource(target, options);
    // Task cancels only: images have actions/cancel-engine-change.
    const op = catalog.action(resource, /^actions\/cancel(-tasks?)?$/, "cancel",
      resource.name === "scheduled-tasks" ? " To cancel a scheduled task, delete it with fog_delete." : "");
    return confirmed({ tool: "cancel_task", target: resource.name, id }, confirm_token, op, async () => {
      const { data: rec } = await fog.resource(resource.path).get(id, options);
      return {
        action: `Cancel on ${resource.name} ${id} "${rec.name ?? ""}"`,
        request: request(op, id),
      };
    }, async (idempotencyKey) => {
      await fog.request(op.method, pathOf(op, id), { ...options, idempotencyKey });
      return { canceled: true, target: resource.name, id };
    }, () => false);
  });

  // ---- Generic tools, driven by FOG's OpenAPI document -----------------

  tool("fog_resources", {
    title: "FOG resources",
    description:
      "Without arguments: every resource FOG's API routes, plugins included (ext/...). With a resource: its operations, " +
      "the FOG permission each needs, its fields, and the fields a list can filter and sort by. Use it to find the names " +
      "for fog_list, fog_get and the other generic tools.",
    inputSchema: { resource: z.string().optional() },
    annotations: READ,
  }, async ({ resource: given }, options) => {
    if (!given) return result({ resources: catalog.names() });
    const resource = await catalog.resource(given, options);
    const filters = {};
    for (const [field, { type, operators }] of catalog.filters(resource)) filters[field] = [type, ...operators].join(", ");
    const text = {
      resource: resource.name,
      operations: resource.operations.map((o) =>
        [`${o.method} ${o.path}`, o.permission && `[${o.permission}]`, o.summary, o.description, o.once.length > 0 && "The answer holds a secret."]
          .filter(Boolean).join(" ")),
      fields: catalog.fields(resource),
      filters,
      sorts: catalog.sorts(resource),
    };
    // These are names and types, not values: nothing to mask.
    return result(new Note(text));
  });

  /** A 422 names the field FOG refused; this adds the names a write takes, for describe(). */
  const withFields = async (resource, call) => {
    try {
      return await call;
    } catch (e) {
      if (e instanceof FogValidationError) {
        const names = Object.entries(catalog.fields(resource)).filter(([, note]) => !note.includes("read-only")).map(([name]) => name);
        e.hint = `A write to ${resource.name} takes: ${names.join(", ")}.`;
      }
      throw e;
    }
  };

  const scalar = z.union([z.string(), z.number(), z.boolean()]);
  const hasList = (value) => Array.isArray(value) || (value !== null && typeof value === "object" && Object.values(value).some(Array.isArray));
  const filterValue = z.union([scalar, z.record(z.string(), scalar)], {
    error: ({ input }) => (hasList(input)
      ? "FOG's API v2 has no filter that matches any value of a list. Make one call for each value, or use a range such as " +
        '{"id":{"gte":3,"lte":9}}.'
      : undefined),
  });
  const filterArg = z.record(z.string(), filterValue).optional().describe(
    'Tests that must all match. A value is an equal test of the whole value: {"imageId":3}. For a wildcard use like, where ' +
    '* matches any text: {"name":{"like":"lab*"}}. The other operators are gt, gte, lt, lte and ne. A list of values, also ' +
    "one with commas, is not possible. fog_resources names the filters of a resource."
  );

  /**
   * The filter, unless a plain value holds a *. That was a wildcard in 0.1.
   * On v2 it is an equal test, which finds nothing and does not say why.
   */
  const checked = (resource, filter) => {
    const known = catalog.filters(resource);
    for (const [field, value] of Object.entries(filter || {})) {
      // A lone * is a value of its own: every minute, in a schedule. FOG itself
      // refuses a field it does not know.
      if (typeof value !== "string" || !value.includes("*") || value === "*" || !known.has(field)) continue;
      const { operators } = known.get(field);
      throw new Error(`The filter ${JSON.stringify({ [field]: value })} is an equal test: * is not a wildcard in it. ` + (operators.includes("like")
        ? `Use ${JSON.stringify({ [field]: { like: value } })}.`
        : `${field} has no wildcard test. Its operators are: ${operators.join(", ")}.`));
    }
    return filter;
  };

  tool("fog_list", {
    title: "List a resource",
    description: "One page of any resource's rows, with optional filter, sort and field list.",
    inputSchema: {
      resource: resourceArg,
      filter: filterArg,
      sort: z.string().optional().describe("Fields joined by commas; - before a field sorts descending"),
      fields: z.array(z.string()).optional().describe("Keep only these fields; the id is always there"),
      limit: z.number().int().min(1).max(500).optional().describe("Rows per page (default 50)"),
      cursor: z.string().optional().describe("next_cursor from the previous page, with the same filter and sort"),
    },
    annotations: READ,
  }, async ({ resource: given, filter, sort, fields, limit = 50, cursor }, options) => {
    const resource = await catalog.resource(given, options);
    catalog.operation(resource, "list");
    const query = { filter: checked(resource, filter), sort: sort?.split(",").map((s) => s.trim()), fields, limit, cursor };
    const { data, total, nextCursor } = await page(resource.path, query, options);
    return result({ rows: data, total, next_cursor: nextCursor }, around(resource.record));
  });

  tool("fog_get", {
    title: "Get a record",
    description: "One record of any resource by id.",
    inputSchema: { resource: resourceArg, id: z.number().int().positive() },
    annotations: READ,
  }, async ({ resource: given, id }, options) => {
    const resource = await catalog.resource(given, options);
    catalog.operation(resource, "get");
    return result((await fog.resource(resource.path).get(id, options)).data, catalog.marks(resource.record));
  });

  tool("fog_search", {
    title: "Search a resource",
    description: "Find the rows of any resource whose name, or another text field, holds a term.",
    inputSchema: {
      resource: resourceArg,
      term: z.string().min(1),
      field: z.string().optional().describe("The text field to search (default name)"),
      limit: z.number().int().min(1).max(500).optional().describe("Most rows to return (default 50)"),
    },
    annotations: READ,
  }, async ({ resource: given, term, field = "name", limit = 50 }, options) => {
    const resource = await catalog.resource(given, options);
    catalog.operation(resource, "list");
    const text = [...catalog.filters(resource)].filter(([, f]) => f.operators.includes("like")).map(([name]) => name);
    if (!text.includes(field)) {
      throw new Error(`${resource.name} has no text field "${field}" to search. Give one of these as field: ${text.join(", ")}.`);
    }
    const { data, total } = await page(resource.path, { filter: { [field]: { like: `*${term}*` } }, limit }, options);
    return result({ rows: data, total }, around(resource.record));
  });

  tool("fog_count", {
    title: "Count a resource",
    description: "How many rows of a resource match a filter.",
    inputSchema: { resource: resourceArg, filter: filterArg },
    annotations: READ,
  }, async ({ resource: given, filter }, options) => {
    const resource = await catalog.resource(given, options);
    catalog.operation(resource, "list");
    return result({ total: (await page(resource.path, { filter: checked(resource, filter), limit: 1 }, options)).total });
  });

  tool("fog_create", {
    title: "Create a record",
    // Confirmed like a task: a generic create reaches every resource FOG
    // routes, and some of them start work on machines (a scheduled deploy,
    // a multicast session, a file deletion). A list of such resources would
    // miss the next one a plugin adds.
    description:
      "Create a record of any resource. Two calls: the first returns a preview and a confirm_token and " +
      "changes nothing; the second creates. Some resources start work on machines (scheduled-tasks, " +
      "multicast-sessions, file-deletions): prefer fog_start_task to queue a task.",
    inputSchema: { resource: resourceArg, fields: z.record(z.string(), z.unknown()), confirm_token: confirmArg },
    annotations: DESTROY,
  }, async ({ resource: given, fields, confirm_token }, options) => {
    const resource = await catalog.resource(given, options);
    const op = catalog.operation(resource, "create");
    const body = sortedKeys(fields);
    return confirmed({ tool: "create", resource: resource.name, fields }, confirm_token, op,
      async () => ({ action: `Create a record of ${resource.name}`, request: request(op, undefined, body) }),
      async (idempotencyKey) => ({
        created: issued(op, (await withFields(resource, fog.resource(resource.path).create(body, { ...options, idempotencyKey }))).data),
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
      resource: resourceArg,
      id: z.number().int().positive(),
      fields: z.record(z.string(), z.unknown()),
      confirm_token: confirmArg,
    },
    annotations: DESTROY,
  }, async ({ resource: given, id, fields, confirm_token }, options) => {
    const resource = await catalog.resource(given, options);
    const op = catalog.operation(resource, "patch");
    return confirmed({ tool: "update", resource: resource.name, id, fields }, confirm_token, op, async (keep) => {
      const { record: rec, tag } = await readTagged(resource, id, options);
      // The PATCH applies only to the record the preview showed. A change
      // by someone else since, or a retry after a PATCH that landed, gets
      // FOG's 412 instead of a silent overwrite.
      keep(tag);
      // The new value of a secret setting is as secret as the stored one.
      const hidden = new Set(Object.keys(fields).filter((k) => catalog.withholds(op, k, rec)));
      // Masked here: changes puts from and to between a field and its value.
      const marks = catalog.marks(op.record);
      const masked = (k, v) => new Note(hidden.has(k) ? shape(v, marks.field(k).marks, true) : shape({ [k]: v }, marks)[k]);
      const from = (k) => (hidden.has(k) ? new Note("(stored value is hidden)") : k in rec ? masked(k, rec[k]) : new Note("(FOG does not return this field)"));
      const shown = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, masked(k, v)]));
      return guard({
        action: `Update ${resource.name} ${id} "${rec.name ?? ""}"`,
        changes: Object.fromEntries(Object.keys(fields).map((k) => [k, { from: from(k), to: shown[k] }])),
        request: request(op, id, shown, tag),
      }, tag, resource.name);
    }, async (_key, tag) => {
      // Without If-Match a resent PATCH could overwrite a change made in
      // between, so the SDK must not repeat it either.
      const guarded = tag ? { ifMatch: tag } : { maxRetries: 0 };
      const { data } = await withFields(resource, fog.resource(resource.path).patch(id, fields, { ...options, ...guarded }));
      return { updated: data };
    }, (tag) => Boolean(tag));
  });

  tool("fog_delete", {
    title: "Delete a record",
    description: "Delete one record of any resource. Two calls: the first returns the record and a confirm_token; the second deletes.",
    inputSchema: { resource: resourceArg, id: z.number().int().positive(), confirm_token: confirmArg },
    annotations: DESTROY,
  }, async ({ resource: given, id, confirm_token }, options) => {
    const resource = await catalog.resource(given, options);
    const op = catalog.operation(resource, "delete");
    return confirmed({ tool: "delete", resource: resource.name, id }, confirm_token, op, async (keep) => {
      // A few resources can be deleted and not read, so there is no record to show.
      const readable = resource.operations.some((o) => o.kind === "get");
      const { record, tag } = readable ? await readTagged(resource, id, options) : {};
      keep(tag);
      return guard({ action: `Delete ${resource.name} ${id}`, record, request: request(op, id, undefined, tag) }, tag, resource.name);
    }, async (_key, tag) => {
      const { data, status } = await fog.resource(resource.path).delete(id, { ...options, ifMatch: tag });
      // A 202 means FOG removes the files later and keeps the row until then.
      return status === 202 ? { deleted: false, accepted: true, record: data } : { deleted: true, resource: resource.name, id };
    });
  });

  return () => registered.forEach((t) => t.remove());
}
