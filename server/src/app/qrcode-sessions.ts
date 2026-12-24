// Scoped custody for explicit QR operations on builtin channels
// (qq, feishu, wechat). The session-local claim check returns
// ACCOUNT_IN_USE when another live session holds the credential;
// running channel drivers are not cross-checked.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import QRCode from "qrcode";
import { manageFeishu } from "../channels/builtin/feishu/management.ts";
import { manageQq } from "../channels/builtin/qq/management.ts";
import { manageWechat } from "../channels/builtin/wechat/management.ts";
import { loadBuiltinDescriptor } from "../channels/registry.ts";
import {
  channelConfigDefaults,
  type ChannelDescriptor,
} from "../channel-protocol/descriptor.ts";
import { expandHome, loadAgentProfile } from "../config/agent-config.ts";
import { configPath, loadRootConfig } from "../config/root-config.ts";
import { extractRequestToken } from "./auth-routes.ts";
import type { AuthStore } from "./auth-store.ts";

type JsonObj = Record<string, unknown>;

const MAX_SESSIONS = 128;
const SESSION_TTL_MS = 300_000;
const TERMINAL_TTL_MS = 60_000;

export class ManagementError extends Error {
  readonly reasonCode: string;
  readonly sideEffectPossible: boolean;
  constructor(reasonCode: string, opts: { sideEffectPossible?: boolean } = {}) {
    super(reasonCode);
    this.name = "ManagementError";
    this.reasonCode = reasonCode;
    this.sideEffectPossible = opts.sideEffectPossible ?? false;
  }
}

export class QrcodeHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "QrcodeHttpError";
    this.status = status;
  }
}

export function managementHttpStatus(reasonCode: string): number {
  if (
    reasonCode === "PLUGIN_NOT_INSTALLED" ||
    reasonCode === "CHANNEL_UNAVAILABLE"
  )
    return 404;
  if (reasonCode === "PLUGIN_DISABLED") return 403;
  if (
    reasonCode === "MANAGEMENT_INVALID_REQUEST" ||
    reasonCode === "MANAGEMENT_UNSUPPORTED"
  )
    return 400;
  if (
    reasonCode === "MANAGEMENT_BUSY" ||
    reasonCode === "ACCOUNT_IN_USE" ||
    reasonCode === "SOURCE_REVISION_MISMATCH" ||
    reasonCode === "IDENTITY_MISMATCH"
  ) {
    return 409;
  }
  if (reasonCode === "MANAGEMENT_TIMEOUT") return 504;
  if (
    reasonCode === "MANAGEMENT_CLOSED" ||
    reasonCode === "MANAGEMENT_CLEANUP_FAILED"
  )
    return 503;
  return 502;
}

export function generateQrcodeImage(scanUrl: string): Promise<string> {
  return QRCode.toDataURL(scanUrl, {
    errorCorrectionLevel: "M",
    margin: 2,
    scale: 6,
  }).then((dataUrl) => dataUrl.replace(/^data:image\/png;base64,/, ""));
}

export interface ManagementResultLike {
  outcome: string;
  reason_code: string | null;
  result: unknown;
  plugin_id?: unknown;
  workspace_id?: unknown;
  channel_key?: unknown;
  [key: string]: unknown;
}

const MANAGEMENT_CAPABILITIES: Record<string, string> = {
  "qrcode.fetch": "channel.management.qrcode.v1",
  "qrcode.poll": "channel.management.qrcode.v1",
  "connection.verify": "channel.management.verify.v1",
};

export const PRIVATE_CONFIG_FIELDS = new Set([
  "workspace_dir",
  "media_dir",
  "token_file",
  "token_file_path",
  "bot_token_file",
  "context_file",
  "context_tokens_file",
  "entrypoint",
  "management_entrypoint",
  "credential_keys",
]);

export type ManagementExecuteFn = (req: {
  pluginId: string;
  channelKey: string;
  workspaceId: string;
  operation: string;
  parameters: JsonObj;
  timeoutMs: number;
  descriptor: ChannelDescriptor;
}) => Promise<ManagementResultLike>;

export interface QrcodeSessionsDeps {
  workingDir: string;
  authStore?: AuthStore | null;
  fetchFn?: typeof fetch;
  execute?: ManagementExecuteFn;
  validateConfig?: (channelKey: string, config: JsonObj) => JsonObj;
}

export interface ChannelManagementScope {
  workspaceId: string;
  workspaceDir: string;
  channelKey: string;
  config: JsonObj;
  principalId: string | null;
}

interface QrSession {
  key: string;
  scope: ChannelManagementScope;
  config: JsonObj;
  expiresAt: number;
  options: Record<string, string>;
  status:
    | "fetching"
    | "waiting"
    | "confirmed"
    | "cancelled"
    | "consumed"
    | "failed"
    | "expired";
  continuation: string;
  credentials: Record<string, string>;
  metadata: JsonObj;
  publicStatus: string;
  claims: string[];
  operation: Promise<JsonObj> | null;
  operationDone: boolean;
  operationReject: ((err: unknown) => void) | null;
  commit: Promise<unknown> | null;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: number;
}

function isRecord(value: unknown): value is JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return value === null || value === undefined
    ? value
    : (structuredClone(value) as T);
}

// management_options(): bounded transient strings, field allowlist,
// forbidden private fields.
export function managementOptions(
  value: Record<string, string>,
  opts: { fields?: Iterable<string> | null; forbidden?: Iterable<string> } = {},
): Record<string, string> {
  const entries = Object.entries(value);
  if (entries.length > 16)
    throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
  for (const [name, item] of entries) {
    if (typeof name !== "string" || name.length === 0 || name.length > 128) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
    if (typeof item !== "string" || item.length > 8192) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
  }
  if (opts.fields) {
    const allowed = new Set(opts.fields);
    if (entries.some(([name]) => !allowed.has(name))) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
  }
  if (opts.forbidden) {
    const forbidden = new Set(opts.forbidden);
    if (entries.some(([name]) => forbidden.has(name))) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
  }
  return { ...value };
}

const wechatClaims = new Map<string, QrSession>();

function wechatCredentialScope(config: JsonObj): string | null {
  const credential = config["bot_token"];
  if (typeof credential !== "string" || !credential) return null;
  let url: URL;
  try {
    url = new URL(
      typeof config["base_url"] === "string" && config["base_url"]
        ? config["base_url"]
        : "https://ilinkai.weixin.qq.com",
    );
  } catch {
    throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
  }
  if (/\s/.test(url.hostname)) {
    throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const domain = `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
  return createHash("sha256")
    .update(`credential\0${domain}\0${credential}`)
    .digest("hex");
}

function reserveWechatAuth(owner: QrSession, config: JsonObj): string[] {
  const scope = wechatCredentialScope(config);
  if (scope === null) return [];
  const current = wechatClaims.get(scope);
  if (current !== undefined) {
    if (current === owner) return [scope];
    throw new ManagementError("ACCOUNT_IN_USE");
  }
  wechatClaims.set(scope, owner);
  return [scope];
}

function releaseWechatAuth(claims: string[]): void {
  for (const scope of claims) wechatClaims.delete(scope);
}

export class ChannelQRCodeSessions {
  private readonly deps: QrcodeSessionsDeps;
  private readonly sessions = new Map<string, QrSession>();
  private readonly expired = new Map<
    string,
    { identity: string; until: number }
  >();
  private readonly revoking = new Map<string, number>();
  private closed = false;

  constructor(deps: QrcodeSessionsDeps) {
    this.deps = deps;
  }

  private descriptor(channelKey: string): ChannelDescriptor {
    try {
      return loadBuiltinDescriptor(channelKey);
    } catch {
      throw new ManagementError("PLUGIN_NOT_INSTALLED");
    }
  }

  // resolve_channel_management_scope_async
  async resolveScope(
    req: Request,
    channelKey: string,
  ): Promise<ChannelManagementScope> {
    const { workingDir } = this.deps;
    const root = await loadRootConfig(configPath(workingDir));
    const headerAgent = req.headers.get("x-agent-id");
    const agentId =
      headerAgent ||
      (typeof root.agents.active_agent === "string" && root.agents.active_agent
        ? root.agents.active_agent
        : "default");
    let principalId: string | null = null;
    const store = this.deps.authStore;
    if (store) {
      const token = extractRequestToken(req);
      if (token) principalId = store.verifyToken(token);
    }
    return this.readScope(agentId, channelKey, principalId);
  }

  async readScope(
    workspaceId: string,
    channelKey: string,
    principalId: string | null = null,
  ): Promise<ChannelManagementScope> {
    const { workingDir } = this.deps;
    const root = await loadRootConfig(configPath(workingDir));
    const profiles = root.agents.profiles as Record<
      string,
      { workspace_dir?: unknown; enabled?: unknown }
    >;
    const profile = profiles[workspaceId];
    if (!profile) throw new QrcodeHttpError(404, "Agent not found");
    if (profile.enabled === false) {
      throw new QrcodeHttpError(403, "Agent is disabled");
    }
    const workspaceDir =
      typeof profile.workspace_dir === "string"
        ? expandHome(profile.workspace_dir)
        : "";
    const loaded = await loadAgentProfile(workingDir, workspaceId);
    const channels = isRecord(loaded?.profile["channels"])
      ? (loaded!.profile["channels"] as JsonObj)
      : {};
    const raw = channels[channelKey];
    // A channel that was never saved has no record yet; its scope is the
    // descriptor defaults, matching how save treats the absent record.
    if (raw !== undefined && !isRecord(raw)) {
      throw new QrcodeHttpError(404, "Channel configuration not found");
    }
    let descriptor: ChannelDescriptor | null;
    try {
      descriptor = this.descriptor(channelKey);
    } catch {
      descriptor = null;
    }
    const config = descriptor
      ? { ...channelConfigDefaults(descriptor.config_schema), ...(raw ?? {}) }
      : { ...(raw ?? {}) };
    return {
      workspaceId,
      workspaceDir: join(workspaceDir),
      channelKey,
      config: clone(config),
      principalId,
    };
  }

  private identity(scope: ChannelManagementScope): string {
    return [
      scope.workspaceId,
      scope.workspaceDir,
      scope.channelKey,
      scope.principalId ?? "",
    ].join("\u0000");
  }

  private checkAdmission(scope: ChannelManagementScope): void {
    if (this.closed) throw new ManagementError("MANAGEMENT_CLOSED");
    for (const key of [null, scope.channelKey]) {
      const id = `${scope.workspaceId}\u0000${key ?? ""}`;
      if ((this.revoking.get(id) ?? 0) > 0) {
        throw new ManagementError("MANAGEMENT_BUSY");
      }
    }
  }

  private async admit(scope: ChannelManagementScope): Promise<void> {
    this.checkAdmission(scope);
    const current = await this.readScope(
      scope.workspaceId,
      scope.channelKey,
      scope.principalId,
    );
    this.checkAdmission(scope);
    if (
      this.identity(current) !== this.identity(scope) ||
      JSON.stringify(current.config) !== JSON.stringify(scope.config)
    ) {
      throw new QrcodeHttpError(403, "Channel scope changed");
    }
  }

  private checkSession(session: QrSession): void {
    if (session.status === "expired") {
      throw new QrcodeHttpError(400, "QR session expired");
    }
    if (
      session.status === "cancelled" ||
      session.status === "consumed" ||
      session.status === "failed"
    ) {
      throw new QrcodeHttpError(400, "QR session is no longer active");
    }
    this.checkAdmission(session.scope);
    if (Date.now() >= session.expiresAt) {
      this.invalidate(session, "expired");
      throw new QrcodeHttpError(400, "QR session expired");
    }
  }

  private async validate(session: QrSession): Promise<void> {
    this.checkSession(session);
    await this.admit(session.scope);
    this.checkSession(session);
  }

  private lookup(scope: ChannelManagementScope, token: string): QrSession {
    if (typeof token !== "string" || !token) {
      throw new QrcodeHttpError(400, "Unknown QR session");
    }
    const key = createHash("sha256").update(token).digest("hex");
    const session = this.sessions.get(key);
    if (!session) throw new QrcodeHttpError(400, "Unknown QR session");
    if (this.identity(scope) !== this.identity(session.scope)) {
      throw new QrcodeHttpError(403, "QR session belongs to another scope");
    }
    if (
      Date.now() >= session.expiresAt &&
      session.status !== "cancelled" &&
      session.status !== "consumed" &&
      session.status !== "failed"
    ) {
      this.invalidate(session, "expired");
      void this.close(session);
    }
    return session;
  }

  private invalidate(session: QrSession, status: QrSession["status"]): void {
    session.status = status;
    session.continuation = "";
    session.credentials = {};
    session.metadata = {};
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  }

  private armExpiry(session: QrSession): void {
    if (session.timer !== null) clearTimeout(session.timer);
    const delay = Math.max(0, session.expiresAt - Date.now());
    session.timer = setTimeout(() => {
      this.invalidate(session, "expired");
      void this.close(session);
    }, delay);
    session.timer.unref?.();
  }

  private async close(session: QrSession): Promise<void> {
    if (this.sessions.delete(session.key) && session.status === "expired") {
      // Preserve the poll response without retaining credentials or using active slots.
      const now = Date.now();
      for (const [key, item] of this.expired) {
        if (item.until > now && this.expired.size < MAX_SESSIONS) break;
        this.expired.delete(key);
      }
      this.expired.set(session.key, {
        identity: this.identity(session.scope),
        until: now + TERMINAL_TTL_MS,
      });
    }
    if (session.operationReject && session.operation) {
      session.operationReject(new ManagementError("MANAGEMENT_CLOSED"));
    }
    releaseWechatAuth(session.claims);
    session.claims = [];
    session.config = {};
    session.options = {};
    session.publicStatus = "confirmed";
  }

  private async executeDefault(
    channelKey: string,
    workspaceId: string,
    operation: string,
    parameters: JsonObj,
    timeoutMs: number,
    descriptor: ChannelDescriptor,
  ): Promise<ManagementResultLike> {
    const capability = MANAGEMENT_CAPABILITIES[operation];
    if (!capability) throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    if (!descriptor.capabilities.includes(capability)) {
      throw new ManagementError("MANAGEMENT_UNSUPPORTED");
    }
    const request: JsonObj = {
      request_id: randomUUID(),
      plugin_id: channelKey,
      workspace_id: workspaceId,
      channel_key: channelKey,
      instance_id: `management:${randomUUID().replaceAll("-", "")}`,
      generation: 1,
      source_revision: "",
      operation,
      timeout_ms: timeoutMs,
      parameters,
    };
    const fetchFn = this.deps.fetchFn;
    switch (channelKey) {
      case "qq":
        return manageQq(
          request as Parameters<typeof manageQq>[0],
          fetchFn ? { fetchFn } : {},
        );
      case "feishu":
        return manageFeishu(
          request as Parameters<typeof manageFeishu>[0],
          fetchFn ? { fetchFn } : {},
        );
      case "wechat":
        return manageWechat(
          request as Parameters<typeof manageWechat>[0],
          fetchFn ? { fetchFn } : {},
        );
      default:
        throw new ManagementError("MANAGEMENT_UNSUPPORTED");
    }
  }

  private async execute(
    session: QrSession,
    operation: string,
  ): Promise<JsonObj> {
    const remaining = session.expiresAt - Date.now();
    if (remaining < 1) throw new ManagementError("MANAGEMENT_TIMEOUT");
    const parameters: JsonObj = { config: clone(session.config) };
    if (Object.keys(session.options).length > 0) {
      parameters["options"] = clone(session.options);
    }
    if (operation === "qrcode.poll") {
      parameters["continuation"] = session.continuation;
    }
    const channelKey = session.scope.channelKey;
    let descriptor: ChannelDescriptor;
    try {
      descriptor = this.descriptor(channelKey);
    } catch {
      throw new ManagementError("PLUGIN_NOT_INSTALLED");
    }
    const capTimeout = operation === "qrcode.fetch" ? 35_000 : 65_000;
    const timeoutMs = Math.min(capTimeout, remaining);
    const validatedParams = this.validateParameters(descriptor, parameters);
    let raw: JsonObj;
    try {
      raw = this.deps.execute
        ? await this.deps.execute({
            pluginId: channelKey,
            channelKey,
            workspaceId: session.scope.workspaceId,
            operation,
            parameters: {
              ...validatedParams,
              plugin_id: channelKey,
              workspace_id: session.scope.workspaceId,
              timeout_ms: timeoutMs,
            },
            timeoutMs,
            descriptor,
          })
        : await this.executeDefault(
            channelKey,
            session.scope.workspaceId,
            operation,
            { ...validatedParams },
            timeoutMs,
            descriptor,
          );
    } catch (exc) {
      if (exc instanceof ManagementError) throw exc;
      const name = exc instanceof Error ? exc.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        this.invalidate(session, "expired");
        throw new ManagementError("MANAGEMENT_TIMEOUT", {
          sideEffectPossible: true,
        });
      }
      throw new ManagementError("CHANNEL_UNAVAILABLE");
    }
    if (
      raw.plugin_id !== channelKey ||
      raw.workspace_id !== session.scope.workspaceId ||
      raw.channel_key !== channelKey
    ) {
      // manage* helpers echo identity fields only when present on the
      // request; the default dispatcher always sets them. Injected
      // executors in tests use the same convention.
      const echoMissing =
        raw.plugin_id === undefined &&
        raw.workspace_id === undefined &&
        raw.channel_key === undefined;
      if (!echoMissing) {
        throw new ManagementError("MANAGEMENT_INVALID_RESULT");
      }
    }
    if (raw.outcome !== "ok") {
      throw new ManagementError(
        typeof raw.reason_code === "string"
          ? raw.reason_code
          : "CHANNEL_UNAVAILABLE",
      );
    }
    this.checkSession(session);
    if (!isRecord(raw.result)) {
      throw new ManagementError("MANAGEMENT_INVALID_RESULT");
    }
    return raw.result;
  }

  private validateParameters(
    descriptor: ChannelDescriptor,
    parameters: JsonObj,
  ): JsonObj {
    const config = parameters["config"];
    if (!isRecord(config)) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
    if (Object.keys(config).some((k) => PRIVATE_CONFIG_FIELDS.has(k))) {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
    let validatedConfig: JsonObj;
    try {
      validatedConfig = this.deps.validateConfig
        ? this.deps.validateConfig(descriptor.channel_key, clone(config))
        : clone(config);
    } catch {
      throw new ManagementError("MANAGEMENT_INVALID_REQUEST");
    }
    const out: JsonObj = { config: validatedConfig };
    if ("options" in parameters) {
      const fields = Object.keys(
        ((descriptor.config_schema as JsonObj)?.["properties"] as JsonObj) ??
          {},
      );
      out["options"] = managementOptions(
        parameters["options"] as Record<string, string>,
        { fields, forbidden: PRIVATE_CONFIG_FIELDS },
      );
    }
    if ("continuation" in parameters) {
      out["continuation"] = parameters["continuation"];
    }
    return out;
  }

  private async waitOperation(session: QrSession): Promise<JsonObj> {
    session.waiters++;
    try {
      if (!session.operation) throw new ManagementError("MANAGEMENT_CLOSED");
      return await session.operation;
    } finally {
      session.waiters--;
    }
  }

  private startOperation(
    session: QrSession,
    operation: string,
  ): Promise<JsonObj> {
    let rejectFn: ((err: unknown) => void) | null = null;
    const promise = new Promise<JsonObj>((resolve, reject) => {
      rejectFn = reject;
      this.execute(session, operation).then(resolve, reject);
    });
    session.operation = promise;
    session.operationDone = false;
    session.operationReject = rejectFn;
    void promise.then(
      () => {
        session.operationDone = true;
      },
      () => {
        session.operationDone = true;
      },
    );
    return promise;
  }

  async fetch(
    scope: ChannelManagementScope,
    options: Record<string, string>,
  ): Promise<{ scanUrl: string; pollToken: string }> {
    this.checkAdmission(scope);
    const descriptor = this.descriptor(scope.channelKey);
    if (
      !descriptor.capabilities.includes(
        MANAGEMENT_CAPABILITIES["qrcode.fetch"]!,
      )
    ) {
      throw new ManagementError("MANAGEMENT_UNSUPPORTED");
    }
    const fields = Object.keys(
      ((descriptor.config_schema as JsonObj)?.["properties"] as JsonObj) ?? {},
    );
    const allowed = scope.channelKey === "wechat" ? ["base_url"] : fields;
    const validatedOptions = managementOptions(options, {
      fields: allowed,
      forbidden: PRIVATE_CONFIG_FIELDS,
    });
    const config: JsonObj =
      scope.channelKey === "wechat"
        ? { base_url: scope.config["base_url"] ?? "" }
        : clone(scope.config);
    for (const key of Object.keys(config)) {
      if (PRIVATE_CONFIG_FIELDS.has(key)) delete config[key];
    }
    await this.admit(scope);
    this.checkAdmission(scope);
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new ManagementError("MANAGEMENT_BUSY");
    }
    const token =
      randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    const key = createHash("sha256").update(token).digest("hex");
    const session: QrSession = {
      key,
      scope: clone(scope),
      config,
      expiresAt: Date.now() + SESSION_TTL_MS,
      options: validatedOptions,
      status: "fetching",
      continuation: "",
      credentials: {},
      metadata: {},
      publicStatus: "confirmed",
      claims: [],
      operation: null,
      operationDone: true,
      operationReject: null,
      commit: null,
      timer: null,
      waiters: 0,
    };
    this.sessions.set(key, session);
    this.armExpiry(session);
    try {
      const promise = this.startOperation(session, "qrcode.fetch");
      const raw = await this.waitOperation(session);
      void promise;
      await this.validate(session);
      this.checkSession(session);
      if (session.status !== "fetching") {
        throw new QrcodeHttpError(400, "QR session is no longer fetching");
      }
      const result = raw;
      if (
        typeof result["continuation"] !== "string" ||
        typeof result["scan_url"] !== "string"
      ) {
        throw new ManagementError("MANAGEMENT_INVALID_RESULT");
      }
      session.continuation = result["continuation"];
      if (typeof result["expires_in_seconds"] === "number") {
        session.expiresAt = Date.now() + result["expires_in_seconds"] * 1000;
        this.armExpiry(session);
      }
      session.status = "waiting";
      return { scanUrl: result["scan_url"], pollToken: token };
    } catch (exc) {
      this.invalidate(session, "failed");
      await this.close(session);
      throw exc;
    }
  }

  async poll(
    scope: ChannelManagementScope,
    token: string,
  ): Promise<{ status: string; credentials: Record<string, string> }> {
    const expired = this.expired.get(
      createHash("sha256").update(token).digest("hex"),
    );
    if (
      expired &&
      expired.until > Date.now() &&
      expired.identity === this.identity(scope)
    )
      return { status: "expired", credentials: {} };
    const session = this.lookup(scope, token);
    if (session.status === "expired")
      return { status: "expired", credentials: {} };
    if (
      session.status === "cancelled" ||
      session.status === "consumed" ||
      session.status === "failed"
    ) {
      throw new QrcodeHttpError(400, "QR session is no longer active");
    }
    try {
      await this.validate(session);
    } catch (exc) {
      if (
        exc instanceof QrcodeHttpError &&
        exc.status === 400 &&
        exc.message === "QR session expired"
      ) {
        await this.close(session);
        return { status: "expired", credentials: {} };
      }
      this.invalidate(session, "cancelled");
      await this.close(session);
      throw exc;
    }
    this.checkSession(session);
    if (session.status === "confirmed") {
      return {
        status: session.publicStatus,
        credentials: { ...session.metadata, ...session.credentials } as Record<
          string,
          string
        >,
      };
    }
    if (!session.operation || session.operationDone) {
      this.startOperation(session, "qrcode.poll");
    }
    let raw: JsonObj;
    try {
      raw = await this.waitOperation(session);
    } catch (exc) {
      if (
        exc instanceof QrcodeHttpError &&
        exc.message === "QR session expired"
      ) {
        await this.close(session);
        return { status: "expired", credentials: {} };
      }
      this.invalidate(session, "failed");
      await this.close(session);
      throw exc;
    }
    const statusAfterWait: string = session.status;
    if (statusAfterWait === "expired") {
      await this.close(session);
      return { status: "expired", credentials: {} };
    }
    try {
      await this.validate(session);
    } catch (exc) {
      if (
        exc instanceof QrcodeHttpError &&
        exc.message === "QR session expired"
      ) {
        await this.close(session);
        return { status: "expired", credentials: {} };
      }
      this.invalidate(session, "cancelled");
      await this.close(session);
      throw exc;
    }
    const statusAfterValidate: string = session.status;
    if (
      statusAfterValidate === "cancelled" ||
      statusAfterValidate === "consumed" ||
      statusAfterValidate === "failed"
    ) {
      throw new QrcodeHttpError(400, "QR session is no longer active");
    }
    this.checkSession(session);
    const result = raw;
    const status = String(result["status"] ?? "");
    if (status === "confirmed" || status === "success") {
      const credentials = isRecord(result["credentials"])
        ? (clone(result["credentials"]) as Record<string, string>)
        : {};
      try {
        if (
          !Object.values(credentials).some(Boolean) ||
          "fail_reason" in credentials
        ) {
          throw new ManagementError("MANAGEMENT_INVALID_RESULT");
        }
        if (session.scope.channelKey === "wechat") {
          if (!credentials["bot_token"]) {
            throw new ManagementError("MANAGEMENT_INVALID_RESULT");
          }
          if (credentials["base_url"] === undefined)
            credentials["base_url"] = "";
          session.claims = reserveWechatAuth(session, {
            bot_token: credentials["bot_token"],
            base_url:
              credentials["base_url"] || session.scope.config["base_url"],
          });
        }
      } catch (exc) {
        this.invalidate(session, "failed");
        await this.close(session);
        throw exc;
      }
      session.credentials = credentials;
      session.metadata = isRecord(result["metadata"])
        ? clone(result["metadata"])
        : {};
      session.publicStatus = status;
      session.status = "confirmed";
      session.expiresAt = Math.min(
        session.expiresAt,
        Date.now() + TERMINAL_TTL_MS,
      );
      this.armExpiry(session);
      return {
        status: session.publicStatus,
        credentials: { ...session.metadata, ...session.credentials } as Record<
          string,
          string
        >,
      };
    }
    if (status === "expired" || status === "fail") {
      const resultCredentials = isRecord(result["credentials"])
        ? result["credentials"]
        : {};
      const reason: Record<string, string> = {};
      if (typeof resultCredentials["fail_reason"] === "string") {
        reason["fail_reason"] = resultCredentials["fail_reason"];
      }
      this.invalidate(session, status === "expired" ? "expired" : "failed");
      await this.close(session);
      return { status, credentials: reason };
    }
    session.status = "waiting";
    if (isRecord(result["metadata"]))
      session.metadata = clone(result["metadata"]);
    return {
      status,
      credentials: clone(session.metadata) as Record<string, string>,
    };
  }

  async cancel(scope: ChannelManagementScope, token: string): Promise<void> {
    const session = this.lookup(scope, token);
    if (session.status !== "expired") this.invalidate(session, "cancelled");
    await this.close(session);
  }

  async operationGuard(
    workspaceId: string,
    channelKeys: string[] | null,
    fn: () => Promise<void>,
  ): Promise<void> {
    const channels = channelKeys ?? [null];
    for (const key of channels) {
      const id = `${workspaceId}\u0000${key ?? ""}`;
      this.revoking.set(id, (this.revoking.get(id) ?? 0) + 1);
    }
    try {
      const targets = [...this.sessions.values()].filter(
        (s) =>
          s.scope.workspaceId === workspaceId &&
          (channelKeys === null || channelKeys.includes(s.scope.channelKey)),
      );
      for (const session of targets) this.invalidate(session, "cancelled");
      for (const session of targets) await this.close(session);
      await fn();
    } finally {
      for (const key of channels) {
        const id = `${workspaceId}\u0000${key ?? ""}`;
        const next = (this.revoking.get(id) ?? 1) - 1;
        if (next <= 0) this.revoking.delete(id);
        else this.revoking.set(id, next);
      }
    }
  }

  async revokeWorkspace(workspaceId: string): Promise<void> {
    await this.operationGuard(workspaceId, null, async () => undefined);
  }

  async revokeChannel(workspaceId: string, channelKey: string): Promise<void> {
    await this.operationGuard(workspaceId, [channelKey], async () => undefined);
  }

  async aclose(): Promise<void> {
    this.closed = true;
    const workspaceIds = new Set(
      [...this.sessions.values()].map((s) => s.scope.workspaceId),
    );
    for (const workspaceId of workspaceIds) {
      await this.revokeWorkspace(workspaceId).catch(() => undefined);
    }
  }

  async saveConfirmed<T>(
    scope: ChannelManagementScope,
    token: string,
    values: JsonObj,
    persist: () => Promise<T>,
    onSaved: () => void,
  ): Promise<T> {
    const session = this.lookup(scope, token);
    if (session.commit !== null) {
      throw new QrcodeHttpError(409, "QR save is already in progress");
    }
    try {
      await this.validate(session);
    } catch (exc) {
      if (
        session.status !== "expired" &&
        session.status !== "consumed" &&
        session.status !== "cancelled" &&
        session.status !== "failed"
      ) {
        this.invalidate(session, "cancelled");
      }
      await this.close(session);
      throw exc;
    }
    this.checkSession(session);
    if (session.commit !== null) {
      throw new QrcodeHttpError(409, "QR save is already in progress");
    }
    if (session.status !== "confirmed") {
      throw new QrcodeHttpError(400, "QR session is not confirmed");
    }
    for (const [key, value] of Object.entries(session.credentials)) {
      if (key === "base_url" && !value) {
        if ((values[key] ?? scope.config[key]) !== scope.config[key]) {
          throw new QrcodeHttpError(403, "QR credential mismatch");
        }
      } else if (values[key] !== value) {
        throw new QrcodeHttpError(403, "QR credential mismatch");
      }
    }
    if (
      scope.channelKey === "wechat" &&
      (values["bot_token_file"] ?? scope.config["bot_token_file"]) !==
        scope.config["bot_token_file"]
    ) {
      throw new QrcodeHttpError(403, "QR authentication path changed");
    }
    const commit = (async (): Promise<T> => {
      const result = await persist();
      this.invalidate(session, "consumed");
      return result;
    })();
    session.commit = commit;
    try {
      const result = await commit;
      if (session.commit === commit) session.commit = null;
      const statusAfterCommit: string = session.status;
      if (
        statusAfterCommit === "consumed" ||
        statusAfterCommit === "cancelled" ||
        statusAfterCommit === "expired" ||
        statusAfterCommit === "failed"
      ) {
        await this.close(session);
      }
      onSaved();
      return result;
    } catch (exc) {
      if (session.commit === commit) session.commit = null;
      throw exc;
    }
  }
}
