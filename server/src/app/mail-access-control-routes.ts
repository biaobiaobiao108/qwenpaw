// Port of routers/mail_access_control.py. Agent/store resolution and
// the mail monitor seams are injected; the MCP gate is a no-op in
// current Python (builtin driver always ready), so it is not
// reproduced here.
import type { MailAccessControlStore } from "../mail/mail-access-control-store.ts";
import { validateAclAddress } from "../mail/mail-access-control-store.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";
import type { InboxStore } from "./inbox-store.ts";

export interface MailAccessControlDeps {
  listMailAgents?: () =>
    Array<{ agentId: string; workspaceDir: string }> | undefined;
  storeForAgent?: (
    agentId: string,
  ) => MailAccessControlStore | null | undefined;
  onApproved?: (
    agentId: string,
    address: string,
    pendingInfo: Record<string, unknown> | null,
  ) => void | Promise<void>;
  listProcessingPauses?: () =>
    Promise<Array<Record<string, unknown>>> | undefined;
  resumeProcessing?: (
    agentId: string,
    pauseId: string,
  ) => Promise<boolean> | boolean | undefined;
  inboxStore?: InboxStore | null | undefined;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

interface MailAclEntry {
  agent_id: string;
  address: string;
  remark?: string | null;
  display_name?: string | null;
}

function parseEntries(body: Record<string, unknown>): MailAclEntry[] | null {
  const raw = body["entries"];
  if (!Array.isArray(raw)) return null;
  const entries: MailAclEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      return null;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec["agent_id"] !== "string" ||
      typeof rec["address"] !== "string"
    )
      return null;
    entries.push({
      agent_id: rec["agent_id"],
      address: rec["address"],
      remark: typeof rec["remark"] === "string" ? rec["remark"] : null,
      display_name:
        typeof rec["display_name"] === "string" ? rec["display_name"] : null,
    });
  }
  return entries;
}

function requireValidAddresses(entries: MailAclEntry[]): Response | null {
  for (const entry of entries) {
    try {
      validateAclAddress(entry.address);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 400);
    }
  }
  return null;
}

interface GroupedEntries {
  agentId: string;
  store: MailAccessControlStore;
  entries: MailAclEntry[];
}

function groupActionEntries(
  deps: MailAccessControlDeps,
  entries: MailAclEntry[],
  broadcast = false,
): GroupedEntries[] {
  const grouped: GroupedEntries[] = [];
  const directStores = new Map<string, MailAccessControlStore | null>();
  let broadcastTargets: Array<{
    agentId: string;
    workspaceDir: string;
  }> | null = null;
  const addTo = (
    agentId: string,
    store: MailAccessControlStore,
    entry: MailAclEntry,
  ) => {
    let group = grouped.find((g) => g.store === store && g.agentId === agentId);
    if (!group) {
      group = { agentId, store, entries: [] };
      grouped.push(group);
    }
    group.entries.push(entry);
  };
  for (const entry of entries) {
    if (broadcast && entry.agent_id === "") {
      if (broadcastTargets === null)
        broadcastTargets = deps.listMailAgents?.() ?? [];
      for (const target of broadcastTargets) {
        const store = deps.storeForAgent?.(target.agentId) ?? null;
        if (store) addTo(target.agentId, store, entry);
      }
      continue;
    }
    if (!directStores.has(entry.agent_id))
      directStores.set(
        entry.agent_id,
        deps.storeForAgent?.(entry.agent_id) ?? null,
      );
    const store = directStores.get(entry.agent_id) ?? null;
    if (store) addTo(entry.agent_id, store, entry);
  }
  return grouped;
}

async function markInboxRead(
  deps: MailAccessControlDeps,
  entry: MailAclEntry,
): Promise<void> {
  await deps.inboxStore?.markReadByAclSender(entry.agent_id, entry.address);
}

export async function handleMailAccessControlRoute(
  req: Request,
  deps: MailAccessControlDeps,
  pathname: string,
): Promise<Response | null> {
  const prefix = "/api/mail-access-control";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const method = req.method;
  const storeFor = (agentId: string) => deps.storeForAgent?.(agentId) ?? null;
  const mailAgents = () => deps.listMailAgents?.() ?? [];

  const resumeMatch = rest.match(/^\/processing\/([^/]+)\/resume$/);
  if (resumeMatch && method === "POST") {
    const body = await readJsonBody(req);
    const pauseId = body["pause_id"];
    if (
      typeof pauseId !== "string" ||
      pauseId.length < 1 ||
      pauseId.length > 128
    )
      return detail("Invalid pause_id", 422);
    const agentId = decodeURIComponent(resumeMatch[1]!);
    const resumed = (await deps.resumeProcessing?.(agentId, pauseId)) ?? false;
    if (!resumed)
      return detail(
        "Mail processing pause changed or monitor is not running",
        409,
      );
    return json({ status: "ok" });
  }
  if (rest === "/processing-pauses" && method === "GET") {
    const pauses = (await deps.listProcessingPauses?.()) ?? [];
    return json(pauses);
  }

  if (rest === "/agents" && method === "GET") {
    return json({ agents: mailAgents().map((a) => a.agentId) });
  }
  if (rest === "" && method === "GET") {
    const out: Record<string, unknown> = {};
    for (const agent of mailAgents()) {
      const store = storeFor(agent.agentId);
      if (store) out[agent.agentId] = store.getAcl(agent.agentId);
    }
    return json(out);
  }
  if (rest === "/pending/all" && method === "GET") {
    const result: Array<Record<string, unknown>> = [];
    for (const agent of mailAgents()) {
      const store = storeFor(agent.agentId);
      if (!store) continue;
      const pending = store.getAcl(agent.agentId)["pending"];
      if (Array.isArray(pending))
        result.push(...(pending as Array<Record<string, unknown>>));
    }
    result.sort(
      (a, b) => Number(b["timestamp"] ?? 0) - Number(a["timestamp"] ?? 0),
    );
    return json(result);
  }
  if (rest === "/pending/count" && method === "GET") {
    let count = 0;
    for (const agent of mailAgents()) {
      const store = storeFor(agent.agentId);
      const pending = store?.getAcl(agent.agentId)["pending"];
      if (Array.isArray(pending)) count += pending.length;
    }
    return json({ count });
  }

  const action = (rest: string, method: string): boolean => {
    void method;
    return [
      "/pending/approve",
      "/pending/deny",
      "/pending/dismiss",
      "/pending/remark",
      "/whitelist/add",
      "/whitelist/remove",
      "/blacklist/add",
      "/blacklist/remove",
      "/remark",
    ].includes(rest);
  };

  if (!action(rest, method) || method !== "POST") return null;
  const body = await readJsonBody(req);

  if (rest === "/pending/remark" || rest === "/remark") {
    const agentId =
      typeof body["agent_id"] === "string" ? body["agent_id"] : "";
    const address = typeof body["address"] === "string" ? body["address"] : "";
    const remark = typeof body["remark"] === "string" ? body["remark"] : "";
    const store = storeFor(agentId);
    const found =
      store !== null &&
      (rest === "/pending/remark"
        ? store.updatePendingRemark(agentId, address, remark)
        : store.updateRemark(agentId, address, remark));
    if (!found)
      return detail(
        rest === "/pending/remark"
          ? "Pending entry not found"
          : "Address not found in any list",
        404,
      );
    return json({ status: "ok" });
  }

  const entries = parseEntries(body);
  if (entries === null) return detail("Invalid entries", 422);
  const needsValidation =
    rest === "/whitelist/add" ||
    rest === "/blacklist/add" ||
    rest === "/pending/approve" ||
    rest === "/pending/deny";
  if (needsValidation) {
    const invalid = requireValidAddresses(entries);
    if (invalid) return invalid;
  }
  const broadcast = rest === "/whitelist/add" || rest === "/blacklist/add";
  const grouped = groupActionEntries(deps, entries, broadcast);

  if (rest === "/pending/approve") {
    const approved: Array<[MailAclEntry, Record<string, unknown> | null]> = [];
    for (const group of grouped) {
      const snapshots = group.store.approveMany(
        group.agentId,
        group.entries.map(
          (e) => [e.address, e.remark ?? ""] as [string, string],
        ),
      );
      group.entries.forEach((entry, i) =>
        approved.push([entry, snapshots[i] ?? null]),
      );
    }
    for (const [entry, pendingInfo] of approved) {
      await markInboxRead(deps, entry);
      try {
        if (pendingInfo && deps.onApproved)
          await deps.onApproved(entry.agent_id, entry.address, pendingInfo);
      } catch (exc) {
        console.warn(
          `failed to trigger mail auto-handling after approving sender ${entry.address} for agent ${entry.agent_id}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    return json({ status: "ok", count: approved.length });
  }
  if (rest === "/pending/deny") {
    const denied: MailAclEntry[] = [];
    for (const group of grouped) {
      group.store.denyMany(
        group.agentId,
        group.entries.map(
          (e) => [e.address, e.remark ?? ""] as [string, string],
        ),
      );
      denied.push(...group.entries);
    }
    for (const entry of denied) await markInboxRead(deps, entry);
    return json({ status: "ok", count: denied.length });
  }
  if (rest === "/pending/dismiss") {
    const dismissed: MailAclEntry[] = [];
    for (const group of grouped) {
      group.store.dismissMany(
        group.agentId,
        group.entries.map((e) => e.address),
      );
      dismissed.push(...group.entries);
    }
    for (const entry of dismissed) await markInboxRead(deps, entry);
    return json({ status: "ok", count: dismissed.length });
  }

  let count = 0;
  for (const group of grouped) {
    if (rest === "/whitelist/add")
      count += group.store.addManyToWhitelist(
        group.agentId,
        group.entries.map(
          (e) =>
            [e.address, e.remark ?? "", e.display_name ?? ""] as [
              string,
              string,
              string,
            ],
        ),
      );
    else if (rest === "/whitelist/remove")
      count += group.store.removeManyFromWhitelist(
        group.agentId,
        group.entries.map((e) => e.address),
      );
    else if (rest === "/blacklist/add")
      count += group.store.addManyToBlacklist(
        group.agentId,
        group.entries.map(
          (e) =>
            [e.address, e.remark ?? "", e.display_name ?? ""] as [
              string,
              string,
              string,
            ],
        ),
      );
    else if (rest === "/blacklist/remove")
      count += group.store.removeManyFromBlacklist(
        group.agentId,
        group.entries.map((e) => e.address),
      );
  }
  return json({ status: "ok", count });
}
