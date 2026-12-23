import { patchJson } from "./json-file.ts";
// Port of the channel sections of routers/config.py: list/get/put
// channel configs, schemas catalog, health, restart, single-channel
// update and bot-conflict checks. Python mounts the router at
// /config, so the canonical paths are /api/config/channels*; the
// /api/channels* aliases the TS migration originally chose are kept.
// QR-code session custody lives in qrcode-sessions.ts; the routes
// below delegate fetch/poll/cancel and QR-confirmed saves to it.
import { existsSync, readFileSync } from "node:fs";
import { channelConfigDefaults } from "../channel-protocol/descriptor.ts";
import type { ChannelManager } from "../channels/manager.ts";
import {
  BUILTIN_CHANNEL_KEYS,
  builtinCatalogRow,
  loadBuiltinDescriptor,
  type BuiltinChannelKey,
} from "../channels/registry.ts";
import {
  agentJsonPath,
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import {
  ChannelQRCodeSessions,
  generateQrcodeImage,
  ManagementError,
  managementHttpStatus,
  QrcodeHttpError,
} from "./qrcode-sessions.ts";

export interface ChannelConflictPeer {
  agentId: string;
  agentName: string;
  config: Record<string, unknown> | null;
}

export interface ChannelRouteDeps {
  workingDir?: string;
  channelManagerFor?: (
    agentId: string,
    workspaceDir: string,
  ) => ChannelManager | null;
  channelConflictPeers?: (
    excludeAgentId: string,
    channelName: string,
  ) => Promise<ChannelConflictPeer[]>;
  qrcodeSessions?: ChannelQRCodeSessions | null;
}

// Bot identity fields per channel (Python channels/conflict.py):
// two agents conflict when the same identity is configured on both.
const CHANNEL_IDENTITY_FIELDS: Record<string, string[]> = {
  discord: ["bot_token"],
  telegram: ["bot_token"],
  wechat: ["bot_token"],
  feishu: ["app_id"],
  qq: ["app_id"],
};

export function channelBotIdentity(
  channelName: string,
  config: Record<string, unknown> | null | undefined,
): Array<[string, string]> | null {
  if (!config) return null;
  const fields = CHANNEL_IDENTITY_FIELDS[channelName];
  if (!fields) return null;
  const identity: Array<[string, string]> = fields.map((field) => [
    field,
    String(config[field] ?? "").trim(),
  ]);
  if (identity.some(([, value]) => !value)) return null;
  return identity;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

type JsonObj = Record<string, unknown>;

const RESPONSE_FIELDS = new Set([
  "isBuiltin",
  "owner",
  "form_kind",
  "process_mode",
  "availability",
  "qrcode_available",
  "global_enabled",
  "runtime_state",
  "repair",
  "update",
  "diagnostic",
  "config_schema",
  "config_fields",
  "defaults",
  "label",
  "description",
  "plugin_id",
  "icon",
  "doc_url",
]);

function isBuiltinKey(key: string): key is BuiltinChannelKey {
  return (BUILTIN_CHANNEL_KEYS as readonly string[]).includes(key);
}

function cleanChannelConfig(
  values: JsonObj,
  declared: Record<string, unknown> | null,
): JsonObj {
  const out: JsonObj = {};
  for (const [key, item] of Object.entries(values)) {
    if (RESPONSE_FIELDS.has(key) && !(declared && key in declared)) {
      continue;
    }
    out[key] = item;
  }
  return out;
}

function coerceBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["true", "1", "yes", "on", "t", "y"].includes(v)) return true;
    if (["false", "0", "no", "off", "f", "n"].includes(v)) return false;
  }
  return null;
}

function coerceNumber(value: unknown, integer: boolean): number | null {
  if (typeof value === "number") {
    if (integer && !Number.isInteger(value)) return null;
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isNaN(n)) return null;
    if (integer && !Number.isInteger(n)) return null;
    return n;
  }
  return null;
}

/** Validate one builtin channel config against its descriptor
 * schema (fill defaults, pydantic-ish coercion, type/enum/minimum
 * checks). Throws Error with `<path>: <message>` on first failure,
 * mirroring validate_channel_config's first-error raise. */
export function validateBuiltinChannelConfig(
  key: BuiltinChannelKey,
  values: unknown,
): JsonObj {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new Error("Channel configuration must be an object");
  }
  const descriptor = loadBuiltinDescriptor(key);
  const schema = descriptor.config_schema;
  const properties = schema.properties as Record<string, JsonObj>;
  const cleaned = cleanChannelConfig(values as JsonObj, properties);
  const merged: JsonObj = {
    ...channelConfigDefaults(schema),
    ...cleaned,
  };
  for (const [name, rawField] of Object.entries(properties)) {
    if (!(name in merged) || merged[name] === undefined) continue;
    const field = rawField;
    const value = merged[name];
    const alternatives = Array.isArray(field.anyOf)
      ? (field.anyOf as JsonObj[])
      : null;
    const variants: JsonObj[] = alternatives ?? [field];
    let matched = false;
    let coerced: unknown = value;
    for (const variant of variants) {
      const type = variant.type;
      if (type === "null") {
        if (value === null) {
          matched = true;
          coerced = null;
          break;
        }
        continue;
      }
      if (type === "boolean") {
        const b = coerceBool(value);
        if (b !== null) {
          matched = true;
          coerced = b;
          break;
        }
      } else if (type === "integer") {
        const n = coerceNumber(value, true);
        if (
          n !== null &&
          typeof variant.minimum === "number" &&
          n < variant.minimum
        ) {
          throw new Error(
            `${name}: Input should be greater than or equal to ${variant.minimum}`,
          );
        }
        if (n !== null) {
          matched = true;
          coerced = n;
          break;
        }
      } else if (type === "number") {
        const n = coerceNumber(value, false);
        if (n !== null) {
          matched = true;
          coerced = n;
          break;
        }
      } else if (type === "string") {
        if (typeof value === "string") {
          matched = true;
          coerced = value;
          break;
        }
      } else if (type === "array") {
        if (Array.isArray(value)) {
          matched = true;
          coerced = value;
          break;
        }
      } else if (type === "object") {
        if (
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value)
        ) {
          matched = true;
          coerced = value;
          break;
        }
      } else if (type === undefined) {
        matched = true;
        coerced = value;
        break;
      }
    }
    if (!matched) {
      throw new Error(
        `${name}: Input should be a valid ${String(field.type ?? "value")}`,
      );
    }
    if (
      Array.isArray(field.enum) &&
      !(field.enum as unknown[]).includes(coerced)
    ) {
      throw new Error(
        `${name}: Input should be ${JSON.stringify(field.enum[0])}, ${JSON.stringify(field.enum[1])} or similar`,
      );
    }
    merged[name] = coerced;
  }
  return merged;
}

async function readAgentJson(
  workingDir: string,
  agentId: string,
): Promise<{ path: string | null; raw: JsonObj }> {
  const path = await agentJsonPath(workingDir, agentId);
  if (!path || !existsSync(path)) return { path, raw: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return { path, raw: parsed as JsonObj };
    }
  } catch {
    // Fall through to empty doc.
  }
  return { path, raw: {} };
}

function savedChannels(raw: JsonObj): Record<string, JsonObj> | null {
  const channels = raw.channels;
  if (
    typeof channels !== "object" ||
    channels === null ||
    Array.isArray(channels)
  ) {
    return null;
  }
  const out: Record<string, JsonObj> = {};
  for (const [key, value] of Object.entries(channels as JsonObj)) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      out[key] = value as JsonObj;
    }
  }
  return out;
}

function filledConfig(key: BuiltinChannelKey, saved: JsonObj): JsonObj {
  const descriptor = loadBuiltinDescriptor(key);
  return {
    ...channelConfigDefaults(descriptor.config_schema),
    ...saved,
  };
}

export async function handleChannelRoute(
  req: Request,
  deps: ChannelRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (!deps.workingDir) return null;
  const mounts = ["/api/config/channels", "/api/channels"];
  const mount = mounts.find(
    (p) => pathname === p || pathname.startsWith(p + "/"),
  );
  if (!mount) return null;
  const workingDir = deps.workingDir;
  const method = req.method;
  const url = new URL(req.url);
  const rest = pathname.slice(mount.length);
  const segments = rest
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));

  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const agentId = resolved.agentId;
  const workspaceDir = resolved.profile.workspace_dir;
  const manager = deps.channelManagerFor?.(agentId, workspaceDir) ?? null;
  const { path: agentPath, raw } = await readAgentJson(workingDir, agentId);
  const saved = savedChannels(raw);

  // GET /api/channels/types
  if (method === "GET" && segments.length === 1 && segments[0] === "types") {
    return json([...BUILTIN_CHANNEL_KEYS]);
  }

  // GET /api/channels/schemas
  if (method === "GET" && segments.length === 1 && segments[0] === "schemas") {
    const result: Record<string, JsonObj> = {};
    for (const key of BUILTIN_CHANNEL_KEYS) {
      const row = builtinCatalogRow(key) as unknown as JsonObj;
      const descriptor = loadBuiltinDescriptor(key);
      row.qrcode_available =
        workspaceDir !== "" &&
        descriptor.capabilities.includes("channel.management.qrcode.v1");
      if (manager) {
        const state = manager.channelState(key);
        if (state === "connected") {
          row.availability = "running";
          row.runtime_state = "connected";
        } else if (state === "failed") {
          row.availability = "failed";
          row.runtime_state = "failed";
        } else if (state !== "stopped") {
          row.runtime_state = state;
        }
      }
      result[key] = row;
    }
    return json(result);
  }

  // GET /api/channels
  if (method === "GET" && segments.length === 0) {
    const result: Record<string, JsonObj> = {};
    for (const key of BUILTIN_CHANNEL_KEYS) {
      const entry = saved?.[key];
      const data: JsonObj = entry
        ? { ...filledConfig(key, entry) }
        : {
            ...channelConfigDefaults(loadBuiltinDescriptor(key).config_schema),
          };
      data.isBuiltin = true;
      result[key] = data;
    }
    return json(result);
  }

  // PUT /api/channels
  if (method === "PUT" && segments.length === 0) {
    const body = await readJsonBody(req);
    const updates: Record<string, JsonObj> = {};
    try {
      for (const [key, values] of Object.entries(body)) {
        if (isBuiltinKey(key)) {
          updates[key] = validateBuiltinChannelConfig(key, values);
        } else {
          if (
            typeof values !== "object" ||
            values === null ||
            Array.isArray(values)
          ) {
            return detail("Channel configuration must be an object", 422);
          }
          updates[key] = cleanChannelConfig(values as JsonObj, null);
        }
      }
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 422);
    }
    if (!agentPath) return detail(`Agent '${agentId}' not found`, 404);
    const current = saved ?? {};
    const nextChannels: Record<string, JsonObj> = { ...current, ...updates };
    const changedChannels = Object.entries(updates)
      .filter(
        ([key, value]) =>
          JSON.stringify(current[key] ?? null) !== JSON.stringify(value),
      )
      .map(([key]) => key);
    const persistAll = async (): Promise<void> => {
      await patchJson(agentPath, raw, (doc) => ({
        ...doc,
        channels: { ...((doc.channels as object) ?? current), ...updates },
      }));
      if (manager) {
        for (const [key, value] of Object.entries(updates)) {
          if (
            current[key] &&
            JSON.stringify(current[key]) === JSON.stringify(value)
          ) {
            continue;
          }
          await manager.applyChannelConfig(key, value).catch((exc) => {
            console.warn(
              `Channel ${key} config apply failed (${exc instanceof Error ? exc.name : typeof exc})`,
            );
          });
        }
      }
    };
    if (deps.qrcodeSessions && changedChannels.length > 0) {
      await deps.qrcodeSessions.operationGuard(
        agentId,
        changedChannels,
        persistAll,
      );
    } else {
      await persistAll();
    }
    return json(nextChannels);
  }

  const channelName = segments[0];
  if (!channelName) return null;

  // GET /api/channels/{name}/health
  if (method === "GET" && segments.length === 2 && segments[1] === "health") {
    if (!isBuiltinKey(channelName)) {
      return detail(`Channel '${channelName}' not available`, 404);
    }
    if (!manager) return detail("Channel manager not initialized", 503);
    try {
      return json(manager.getChannelHealth(channelName));
    } catch {
      return detail(
        `Channel '${channelName}' is not running. It may be disabled or not configured.`,
        404,
      );
    }
  }

  // POST /api/channels/{name}/restart
  if (method === "POST" && segments.length === 2 && segments[1] === "restart") {
    if (!isBuiltinKey(channelName)) {
      return detail(`Channel '${channelName}' not available`, 404);
    }
    if (!manager) return detail("Channel manager not initialized", 503);
    try {
      return json(await manager.restartChannel(channelName));
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : String(exc);
      if (
        message.startsWith("Channel '") &&
        message.includes("is not running")
      ) {
        return detail(message, 404);
      }
      return detail(
        `Failed to restart channel '${channelName}': ${message}`,
        500,
      );
    }
  }

  // POST /channels/{name}/conflict-check
  if (
    method === "POST" &&
    segments.length === 2 &&
    segments[1] === "conflict-check"
  ) {
    if (!isBuiltinKey(channelName)) {
      return detail(`Channel '${channelName}' not found`, 404);
    }
    const body = await readJsonBody(req);
    const proposed =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as JsonObj)
        : {};
    if (!proposed.enabled) return json({ conflict: false, agents: [] });
    const proposedIdentity = channelBotIdentity(channelName, proposed);
    if (!proposedIdentity) return json({ conflict: false, agents: [] });
    const peers =
      (await deps.channelConflictPeers?.(agentId, channelName)) ?? [];
    const agents = peers
      .filter(
        (p) =>
          JSON.stringify(channelBotIdentity(channelName, p.config)) ===
          JSON.stringify(proposedIdentity),
      )
      .map((p) => ({ agent_id: p.agentId, agent_name: p.agentName }))
      .sort((a, b) => a.agent_id.localeCompare(b.agent_id));
    return json({ conflict: agents.length > 0, agents });
  }

  // QR code endpoints: GET {name}/qrcode, GET {name}/qrcode/status,
  // DELETE {name}/qrcode. Custody lives in ChannelQRCodeSessions.
  const sessions = deps.qrcodeSessions ?? null;
  const managementFailure = (exc: unknown): Response => {
    if (exc instanceof ManagementError) {
      return detail(exc.reasonCode, managementHttpStatus(exc.reasonCode));
    }
    if (exc instanceof QrcodeHttpError) {
      return detail(exc.message, exc.status);
    }
    throw exc;
  };
  const qrcodeScope = async (): Promise<
    Awaited<ReturnType<ChannelQRCodeSessions["resolveScope"]>> | Response
  > => {
    if (!isBuiltinKey(channelName)) {
      return detail(`QR code not supported for channel: ${channelName}`, 404);
    }
    const descriptor = loadBuiltinDescriptor(channelName);
    if (!descriptor.capabilities.includes("channel.management.qrcode.v1")) {
      return detail(`QR code not supported for channel: ${channelName}`, 404);
    }
    if (sessions === null) return detail("MANAGEMENT_CLOSED", 503);
    try {
      return await sessions.resolveScope(req, channelName);
    } catch (exc) {
      return managementFailure(exc);
    }
  };
  if (method === "GET" && segments.length === 2 && segments[1] === "qrcode") {
    const scope = await qrcodeScope();
    if (scope instanceof Response) return scope;
    try {
      const options: Record<string, string> = {};
      for (const [key, value] of url.searchParams.entries())
        options[key] = value;
      const result = await sessions!.fetch(scope, options);
      let image: string;
      try {
        image = await generateQrcodeImage(result.scanUrl);
      } catch (exc) {
        return detail(
          `QR code image generation failed: ${exc instanceof Error ? exc.message : String(exc)}`,
          500,
        );
      }
      return json({ qrcode_img: image, poll_token: result.pollToken });
    } catch (exc) {
      return managementFailure(exc);
    }
  }
  if (
    method === "GET" &&
    segments.length === 3 &&
    segments[1] === "qrcode" &&
    segments[2] === "status"
  ) {
    const scope = await qrcodeScope();
    if (scope instanceof Response) return scope;
    const token = url.searchParams.get("token") ?? "";
    try {
      const result = await sessions!.poll(scope, token);
      return json({ status: result.status, credentials: result.credentials });
    } catch (exc) {
      return managementFailure(exc);
    }
  }
  if (
    method === "DELETE" &&
    segments.length === 2 &&
    segments[1] === "qrcode"
  ) {
    if (sessions === null) return detail("MANAGEMENT_CLOSED", 503);
    const scope = await qrcodeScope();
    if (scope instanceof Response) return scope;
    const token = url.searchParams.get("token") ?? "";
    try {
      await sessions.cancel(scope, token);
      return new Response(null, { status: 204 });
    } catch (exc) {
      return managementFailure(exc);
    }
  }

  // PUT /channels/{name}: with X-Channel-Auth-Session the save is
  // authorized against the confirmed QR session custody and the
  // config must not have changed since the session was scoped.
  if (method === "PUT" && segments.length === 1) {
    if (!isBuiltinKey(channelName)) {
      return detail(`Channel '${channelName}' not found`, 404);
    }
    const authToken = req.headers.get("x-channel-auth-session");
    if (authToken !== null) {
      if (sessions === null) return detail("MANAGEMENT_CLOSED", 503);
      const scopeOrResponse = await qrcodeScope();
      if (scopeOrResponse instanceof Response) return scopeOrResponse;
      const scope = scopeOrResponse;
      const qrBody = await readJsonBody(req);
      const qrValues: JsonObj = { ...qrBody };
      if (channelName === "wechat") {
        for (const key of ["bot_token_file", "base_url"]) {
          if (!(key in qrValues)) qrValues[key] = scope.config[key] ?? "";
        }
      }
      let qrValidated: JsonObj;
      try {
        qrValidated = validateBuiltinChannelConfig(channelName, qrValues);
      } catch (exc) {
        return detail(exc instanceof Error ? exc.message : String(exc), 422);
      }
      if (!agentPath) return detail(`Agent '${agentId}' not found`, 404);
      try {
        const savedResult = await sessions.saveConfirmed(
          scope,
          authToken,
          qrValidated,
          async () => {
            const fresh = await readAgentJson(workingDir, agentId);
            if (!fresh.path) {
              throw new QrcodeHttpError(404, `Agent '${agentId}' not found`);
            }
            const freshChannels = savedChannels(fresh.raw) ?? {};
            const currentFilled = {
              ...channelConfigDefaults(
                loadBuiltinDescriptor(channelName).config_schema,
              ),
              ...(freshChannels[channelName] ?? {}),
            };
            if (
              JSON.stringify(currentFilled) !== JSON.stringify(scope.config)
            ) {
              throw new QrcodeHttpError(409, "Channel configuration changed");
            }
            await patchJson(fresh.path, fresh.raw, (doc) => {
              const latest = savedChannels(doc) ?? {};
              if (
                JSON.stringify(latest[channelName]) !==
                JSON.stringify(freshChannels[channelName])
              )
                throw new QrcodeHttpError(409, "Channel configuration changed");
              return {
                ...doc,
                channels: { ...latest, [channelName]: qrValidated },
              };
            });
            return qrValidated;
          },
          () => undefined,
        );
        if (manager) {
          await manager
            .applyChannelConfig(channelName, savedResult)
            .catch((exc) => {
              console.warn(
                `Channel ${channelName} config apply failed (${exc instanceof Error ? exc.name : typeof exc})`,
              );
            });
        }
        return json(savedResult);
      } catch (exc) {
        return managementFailure(exc);
      }
    }
    if (!agentPath) return detail(`Agent '${agentId}' not found`, 404);
    const body = await readJsonBody(req);
    let validated: JsonObj;
    try {
      validated = validateBuiltinChannelConfig(channelName, body);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 422);
    }
    const current = saved ?? {};
    const unchanged =
      JSON.stringify(current[channelName]) === JSON.stringify(validated);
    const persistSingle = async (): Promise<void> => {
      await patchJson(agentPath, raw, (doc) => ({
        ...doc,
        channels: {
          ...((doc.channels as object) ?? current),
          [channelName]: validated,
        },
      }));
      if (manager && !unchanged) {
        await manager
          .applyChannelConfig(channelName, validated)
          .catch((exc) => {
            console.warn(
              `Channel ${channelName} config apply failed (${exc instanceof Error ? exc.name : typeof exc})`,
            );
          });
      }
    };
    if (deps.qrcodeSessions && !unchanged) {
      await deps.qrcodeSessions.operationGuard(
        agentId,
        [channelName],
        persistSingle,
      );
    } else {
      await persistSingle();
    }
    return json(validated);
  }

  // GET /channels/{name}
  if (method === "GET" && segments.length === 1) {
    if (!isBuiltinKey(channelName)) {
      return detail(`Channel '${channelName}' not found`, 404);
    }
    if (saved === null) {
      return detail(`Channel '${channelName}' not configured`, 404);
    }
    const entry = saved[channelName];
    if (!entry) return detail(`Channel '${channelName}' not found`, 404);
    return json(filledConfig(channelName, entry));
  }

  return null;
}
