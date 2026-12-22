// Port of routers/access_control.py: whitelist/blacklist/pending
// management endpoints under /api/access-control.
import {
  accessControlStoreForWorkspace,
  type AccessControlStore,
} from "../channels/access-control.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";

export interface AccessControlRouteDeps {
  workingDir?: string;
  /** Channels with access control enabled (manager-backed). */
  accessEnabledChannels?: (agentId: string) => Set<string>;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

interface AclEntry {
  channel: string;
  user_id: string;
  remark: string;
  username: string;
}

function entriesOf(body: Record<string, unknown>): AclEntry[] {
  const raw = Array.isArray(body.entries) ? body.entries : [];
  const out: AclEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    out.push({
      channel: String(record.channel ?? ""),
      user_id: String(record.user_id ?? ""),
      remark: typeof record.remark === "string" ? record.remark : "",
      username: typeof record.username === "string" ? record.username : "",
    });
  }
  return out;
}

async function resolveStore(
  req: Request,
  deps: AccessControlRouteDeps,
): Promise<{ store: AccessControlStore; agentId: string } | Response> {
  const workingDir = deps.workingDir ?? "";
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  return {
    store: accessControlStoreForWorkspace(resolved.profile.workspace_dir),
    agentId: resolved.agentId,
  };
}

export async function handleAccessControlRoute(
  req: Request,
  deps: AccessControlRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (!pathname.startsWith("/api/access-control") || !deps.workingDir) {
    return null;
  }
  const method = req.method;
  const rest = pathname.slice("/api/access-control".length);
  const segments = rest
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));

  const resolved = await resolveStore(req, deps);
  if (resolved instanceof Response) return resolved;
  const { store, agentId } = resolved;

  // GET /api/access-control
  if (method === "GET" && segments.length === 0) {
    const enabled = deps.accessEnabledChannels?.(agentId) ?? new Set<string>();
    const raw = store.getAllAcls();
    const result: Record<string, unknown> = {};
    for (const [key, data] of Object.entries(raw)) {
      const hasData =
        Object.keys(data.whitelist).length > 0 ||
        Object.keys(data.blacklist).length > 0 ||
        data.pending.length > 0;
      if (hasData || enabled.has(key)) result[key] = data;
    }
    for (const name of enabled) {
      if (!(name in result)) {
        result[name] = { whitelist: {}, blacklist: {}, pending: [] };
      }
    }
    return json(result);
  }

  // GET /api/access-control/pending/all
  if (
    method === "GET" &&
    segments.length === 2 &&
    segments[0] === "pending" &&
    segments[1] === "all"
  ) {
    return json(store.getAllPending());
  }

  if (method === "POST") {
    const body = await readJsonBody(req);
    const entries = entriesOf(body);
    const str = (key: string): string =>
      typeof body[key] === "string" ? (body[key] as string) : "";
    const route2 = `${segments[0] ?? ""}/${segments[1] ?? ""}`;
    switch (route2) {
      case "pending/approve":
        for (const e of entries)
          store.approvePending(e.channel, e.user_id, e.remark);
        return json({ status: "ok", count: entries.length });
      case "pending/deny":
        for (const e of entries)
          store.denyPending(e.channel, e.user_id, e.remark);
        return json({ status: "ok", count: entries.length });
      case "pending/dismiss":
        for (const e of entries) store.dismissPending(e.channel, e.user_id);
        return json({ status: "ok", count: entries.length });
      case "pending/remark": {
        const found = store.updatePendingRemark(
          str("channel"),
          str("user_id"),
          str("remark"),
        );
        if (!found) return detail("Pending entry not found", 404);
        return json({ status: "ok" });
      }
      case "whitelist/add":
        for (const e of entries) {
          store.addToWhitelist(e.channel, e.user_id, e.remark, e.username);
        }
        return json({ status: "ok", count: entries.length });
      case "whitelist/remove":
        for (const e of entries)
          store.removeFromWhitelist(e.channel, e.user_id);
        return json({ status: "ok", count: entries.length });
      case "blacklist/add":
        for (const e of entries) {
          store.addToBlacklist(e.channel, e.user_id, e.remark, e.username);
        }
        return json({ status: "ok", count: entries.length });
      case "blacklist/remove":
        for (const e of entries)
          store.removeFromBlacklist(e.channel, e.user_id);
        return json({ status: "ok", count: entries.length });
      case "remark/": {
        const found = store.updateRemark(
          str("channel"),
          str("user_id"),
          str("remark"),
        );
        if (!found) return detail("User not found in any list", 404);
        return json({ status: "ok" });
      }
      case "username/": {
        const found = store.updateUsername(
          str("channel"),
          str("user_id"),
          str("username"),
        );
        if (!found) return detail("User not found in any list", 404);
        return json({ status: "ok" });
      }
      default:
        return null;
    }
  }

  // GET /api/access-control/{channel}
  if (method === "GET" && segments.length === 1) {
    return json(store.getAcl(segments[0] as string));
  }

  return null;
}
