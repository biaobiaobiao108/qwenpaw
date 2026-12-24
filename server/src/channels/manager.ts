// TS-native channel manager: owns builtin driver lifecycles for one
// agent workspace, applies the access-control gate and no-text
// debounce at consume time (mirroring base.py `_consume_one_request`
// order), merges drained batches per ACL identity, and dispatches
// to the registered agent handler. Dispatch registration is the
// seam.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { channelConfigDefaults } from "../channel-protocol/descriptor.ts";
import type { ContentPart } from "../channel-protocol/content-part.ts";
import {
  accessControlStoreForWorkspace,
  type AccessControlStore,
} from "./access-control.ts";
import { UnifiedQueueManager, type EnqueueResult } from "./queue.ts";
import { BUILTIN_CHANNEL_KEYS, loadBuiltinDescriptor } from "./registry.ts";
import { createBuiltinDriver, type CreateDriverDeps } from "./drivers.ts";
import type {
  ChannelDriver,
  ChannelInboundEvent,
  ChannelState,
} from "./protocol.ts";
import {
  defaultRenderStyle,
  displayConfigFromConfig,
  messageToParts,
} from "./renderer.ts";

export interface ChannelDispatchRequest {
  channel: string;
  event: ChannelInboundEvent;
  sessionId: string;
  route: Record<string, string>;
  reply: (parts: ContentPart[]) => Promise<void>;
}

export type ChannelDispatchHandler = (
  req: ChannelDispatchRequest,
) => Promise<void>;

export interface ChannelManagerDeps {
  workspaceDir: string;
  loadConfigs: () => Promise<Record<string, Record<string, unknown>>>;
  driverDeps?: CreateDriverDeps;
  createDriver?: (
    key: string,
    config: Record<string, unknown>,
  ) => ChannelDriver;
  accessStore?: AccessControlStore;
  language?: string;
  queueMaxsize?: number;
  /** Console channel push sink (Python ConsoleChannel push store).
   * When set, sends to channel `console` without a registered
   * driver append here instead of throwing. */
  consolePushAppend?: ((sessionId: string, text: string) => void) | undefined;
}

export interface ChannelHealth {
  channel: string;
  status: "healthy" | "unhealthy";
  detail: string;
}

interface ChannelEntry {
  key: string;
  config: Record<string, unknown>;
  driver: ChannelDriver | null;
  state: ChannelState | "stopped";
  lastError: string | null;
}

const ACL_I18N: Record<string, Record<string, string>> = {
  blocked: {
    zh: "您已被禁止访问此智能体。",
    en: "You have been blocked from this agent.",
  },
  pending: {
    zh: "您目前没有访问此智能体的权限，需要审批。\nID: {sender_id}",
    en: "You do not have access to this agent. Approval required.\nID: {sender_id}",
  },
};

function boolOf(value: unknown): boolean {
  return value === true;
}

function normalizeChannelConfig(
  key: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const defaults: Record<string, unknown> = (
    BUILTIN_CHANNEL_KEYS as readonly string[]
  ).includes(key)
    ? channelConfigDefaults(loadBuiltinDescriptor(key).config_schema)
    : {
        dm_policy: "allowlist",
        group_policy: "allowlist",
        access_control_dm: true,
        access_control_group: true,
      };
  for (const [name, value] of Object.entries(config)) {
    if (value !== undefined) defaults[name] = value;
  }
  return defaults;
}

function aclIdentityOf(event: ChannelInboundEvent): string {
  return event.acl_sender_id || event.sender_id || "";
}

/** Split a drained batch into runs sharing one ACL identity. */
export function splitBatchByAclIdentity(
  batch: ChannelInboundEvent[],
): ChannelInboundEvent[][] {
  const groups: ChannelInboundEvent[][] = [];
  let currentIdentity: string | null = null;
  for (const event of batch) {
    const identity = aclIdentityOf(event);
    if (groups.length > 0 && identity === currentIdentity) {
      (groups[groups.length - 1] as ChannelInboundEvent[]).push(event);
    } else {
      groups.push([event]);
      currentIdentity = identity;
    }
  }
  return groups;
}

const MERGE_META_OVERRIDE_KEYS = [
  "reply_future",
  "reply_loop",
  "incoming_message",
  "conversation_id",
  "message_id",
] as const;

export function mergeEvents(
  events: ChannelInboundEvent[],
): ChannelInboundEvent {
  const first = events[0] as ChannelInboundEvent;
  const parts: ContentPart[] = [];
  const meta: Record<string, string> = { ...first.meta };
  for (const event of events) {
    parts.push(...event.content_parts);
    for (const key of MERGE_META_OVERRIDE_KEYS) {
      if (key in event.meta) meta[key] = event.meta[key] as string;
    }
  }
  return { ...first, content_parts: parts, meta };
}

function eventMetadataSource(
  event: Record<string, unknown>,
): Record<string, unknown> | null {
  let metadata = event["metadata"];
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    const message = event["message"];
    metadata =
      message !== null && typeof message === "object" && !Array.isArray(message)
        ? (message as Record<string, unknown>)["metadata"]
        : null;
  }
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  )
    return null;
  const record = metadata as Record<string, unknown>;
  const nested = record["metadata"];
  return nested !== null && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : record;
}

const FALLBACK_FIELDS = [
  "from_provider_id",
  "from_model_id",
  "to_provider_id",
  "to_model_id",
  "reason_kind",
] as const;

export function modelFallbackNotices(event: Record<string, unknown>): string[] {
  const source = eventMetadataSource(event);
  if (!source) return [];
  const rawEvents = source["qwenpaw_model_fallbacks"];
  if (!Array.isArray(rawEvents)) return [];
  const seen = new Set<string>();
  const notices: string[] = [];
  for (const raw of rawEvents) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec["type"] !== "model_fallback") continue;
    if (!FALLBACK_FIELDS.every((f) => typeof rec[f] === "string")) continue;
    const key = FALLBACK_FIELDS.map((f) => String(rec[f])).join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    notices.push(
      `Model switched from ${String(rec["from_provider_id"])}:${String(rec["from_model_id"])} to ${String(rec["to_provider_id"])}:${String(rec["to_model_id"])} (${String(rec["reason_kind"])}).`,
    );
  }
  return notices;
}

export function mediaOmittedNotice(event: Record<string, unknown>): string {
  const source = eventMetadataSource(event);
  if (!source) return "";
  const raw = source["qwenpaw_media_omitted"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "";
  const rec = raw as Record<string, unknown>;
  const count = rec["count"];
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0)
    return "";
  const reason = rec["reason"];
  const suffix =
    typeof reason === "string" && reason.trim() ? ` (${reason})` : "";
  return `${count} media item(s) did not reach the model${suffix}. The original files are still available.`;
}

export class ChannelManager {
  private readonly deps: ChannelManagerDeps;
  private readonly store: AccessControlStore;
  private readonly storeFileExistedBefore: boolean;
  private readonly queue: UnifiedQueueManager<ChannelInboundEvent>;
  private readonly entries = new Map<string, ChannelEntry>();
  private readonly pendingContent = new Map<string, ContentPart[]>();
  private dispatchHandler: ChannelDispatchHandler | null = null;
  private stopping = false;
  private started = false;

  constructor(deps: ChannelManagerDeps) {
    this.deps = deps;
    const storePath = join(deps.workspaceDir, "access_control.json");
    this.storeFileExistedBefore = existsSync(storePath);
    this.store =
      deps.accessStore ?? accessControlStoreForWorkspace(deps.workspaceDir);
    this.queue = new UnifiedQueueManager<ChannelInboundEvent>(
      (batch, channelId) => this.consumeBatch(batch, channelId),
      { queueMaxsize: deps.queueMaxsize ?? 1000 },
    );
  }

  setDispatchHandler(handler: ChannelDispatchHandler): void {
    this.dispatchHandler = handler;
  }

  accessStoreRef(): AccessControlStore {
    return this.store;
  }

  accessEnabledChannels(): Set<string> {
    const out = new Set<string>();
    for (const entry of this.entries.values()) {
      if (
        boolOf(entry.config.access_control_dm) ||
        boolOf(entry.config.access_control_group)
      ) {
        out.add(entry.key);
      }
    }
    return out;
  }

  channelKeys(): string[] {
    return [...this.entries.keys()];
  }

  channelState(key: string): string {
    return this.entries.get(key)?.state ?? "stopped";
  }

  queueManager(): UnifiedQueueManager<ChannelInboundEvent> {
    return this.queue;
  }

  async startAll(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.queue.startCleanupLoop();
    const configs = await this.deps.loadConfigs();
    for (const [key, config] of Object.entries(configs)) {
      const normalized = normalizeChannelConfig(key, config);
      this.entries.set(key, {
        key,
        config: normalized,
        driver: null,
        state: "stopped",
        lastError: null,
      });
      this.maybeImportAllowFrom(key, normalized);
    }
    const starts: Promise<unknown>[] = [];
    for (const entry of this.entries.values()) {
      if (boolOf(entry.config.enabled)) {
        starts.push(this.startEntry(entry));
      }
    }
    await Promise.allSettled(starts);
  }

  private maybeImportAllowFrom(
    channel: string,
    config: Record<string, unknown>,
  ): void {
    if (this.storeFileExistedBefore) return;
    const raw = config.allow_from;
    if (!Array.isArray(raw) || raw.length === 0) return;
    const ids = new Set(raw.map((v) => String(v)));
    try {
      this.store.importAllowFrom(channel, ids);
    } catch (exc) {
      console.warn(
        `Feishu allow_from migration failed for ${channel} (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  private async createDriverFor(
    key: string,
    config: Record<string, unknown>,
  ): Promise<ChannelDriver> {
    if (this.deps.createDriver) return this.deps.createDriver(key, config);
    return createBuiltinDriver(
      key,
      { ...config, workspace_dir: this.deps.workspaceDir },
      this.deps.driverDeps ?? {},
    );
  }

  private async startEntry(entry: ChannelEntry): Promise<void> {
    if (entry.driver) return;
    let driver: ChannelDriver;
    if (
      !boolOf(entry.config.access_control_dm) &&
      !boolOf(entry.config.access_control_group) &&
      entry.config.dm_policy !== "allowlist" &&
      entry.config.group_policy !== "allowlist"
    ) {
      console.warn(
        `Channel ${entry.key} has open access control: anyone who can message this bot can drive agent tools. Enable access control in channel settings to require approval first.`,
      );
    }
    try {
      driver = await this.createDriverFor(entry.key, entry.config);
    } catch (exc) {
      entry.state = "failed";
      entry.lastError = exc instanceof Error ? exc.message : String(exc);
      console.warn(
        `Channel ${entry.key} driver creation failed: ${entry.lastError}`,
      );
      return;
    }
    entry.driver = driver;
    entry.state = "connecting";
    entry.lastError = null;
    try {
      await driver.start(
        (event) => this.onInbound(entry.key, event),
        async (state) => {
          entry.state = state;
          if (state === "failed") {
            entry.lastError = entry.lastError ?? "driver failed to start";
          }
        },
      );
    } catch (exc) {
      entry.state = "failed";
      entry.lastError = exc instanceof Error ? exc.message : String(exc);
      entry.driver = null;
      console.warn(`Channel ${entry.key} start failed: ${entry.lastError}`);
    }
  }

  private async stopEntry(entry: ChannelEntry): Promise<void> {
    const driver = entry.driver;
    entry.driver = null;
    entry.state = "stopped";
    if (driver) {
      try {
        await driver.stop();
      } catch (exc) {
        console.warn(
          `Channel ${entry.key} stop failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
      }
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    this.started = false;
    for (const entry of this.entries.values()) {
      await this.stopEntry(entry);
    }
    this.pendingContent.clear();
    try {
      await this.queue.stopAll();
    } catch (exc) {
      console.warn(
        `Channel queue stop incomplete (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  async startOne(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`Channel not found: ${key}`);
    await this.startEntry(entry);
  }

  async stopOne(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`Channel not found: ${key}`);
    await this.stopEntry(entry);
  }

  async restartChannel(key: string): Promise<ChannelHealth> {
    const entry = this.entries.get(key);
    if (!entry || !entry.driver) {
      throw new Error(
        `Channel '${key}' is not running. It may be disabled or not configured.`,
      );
    }
    await this.stopEntry(entry);
    await this.startEntry(entry);
    return this.getChannelHealth(key);
  }

  async applyChannelConfig(
    key: string,
    config: Record<string, unknown>,
  ): Promise<void> {
    const normalized = normalizeChannelConfig(key, config);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        key,
        config: normalized,
        driver: null,
        state: "stopped",
        lastError: null,
      };
      this.entries.set(key, entry);
    }
    const wasRunning = entry.driver !== null;
    entry.config = normalized;
    if (boolOf(normalized.enabled)) {
      if (wasRunning) await this.stopEntry(entry);
      if (!this.started) {
        this.started = true;
        this.stopping = false;
        this.queue.startCleanupLoop();
      }
      await this.startEntry(entry);
    } else if (wasRunning) {
      await this.stopEntry(entry);
    }
  }

  getChannelHealth(key: string): ChannelHealth {
    const entry = this.entries.get(key);
    if (!entry || !entry.driver) {
      throw new Error(`Channel not found: ${key}`);
    }
    if (entry.state === "failed") {
      return {
        channel: key,
        status: "unhealthy",
        detail: entry.lastError ?? "Channel failed to start.",
      };
    }
    return {
      channel: key,
      status: "healthy",
      detail: "Channel is loaded and running.",
    };
  }

  async clearQueue(channel?: string, session?: string): Promise<number> {
    if (channel && session) {
      return this.queue.clearQueue(channel, session, 0);
    }
    let cleared = 0;
    for (const entry of this.entries.values()) {
      if (channel && entry.key !== channel) continue;
      const metrics = this.queue.getMetrics();
      for (const q of metrics.queues) {
        if (q.channel_id !== entry.key) continue;
        if (session && q.session_id !== session) continue;
        cleared += await this.queue.clearQueue(
          q.channel_id,
          q.session_id,
          q.priority_level,
        );
      }
    }
    return cleared;
  }

  private aclMessage(decision: string, senderId: string): string {
    const langRaw = this.deps.language ?? "zh";
    const lang =
      langRaw in ACL_I18N ? langRaw : langRaw.startsWith("zh") ? "zh" : "en";
    const template =
      (ACL_I18N[decision] as Record<string, string> | undefined)?.[lang] ??
      decision;
    return template.replace("{sender_id}", senderId);
  }

  private async accessControlGate(
    entry: ChannelEntry,
    event: ChannelInboundEvent,
  ): Promise<boolean> {
    const config = entry.config;
    const controlDm = boolOf(config.access_control_dm);
    const controlGroup = boolOf(config.access_control_group);
    const enabled = controlDm || controlGroup;
    const senderId = event.acl_sender_id || event.sender_id || "";
    const isGroup = event.meta.is_group === "true";
    if (senderId && !enabled) return false;
    if (!senderId) {
      const policy = String(
        (isGroup ? config.group_policy : config.dm_policy) ?? "allowlist",
      );
      const controlled = isGroup ? controlGroup : controlDm;
      return policy !== "open" || controlled;
    }
    if (!enabled) return false;
    if (isGroup && !controlGroup) return false;
    if (!isGroup && !controlDm) return false;
    const firstText =
      event.content_parts.find((p) => p.type === "text")?.text ?? "";
    const username = event.meta.user_name || event.meta.username || "";
    const decision = this.store.checkOrAddPending(
      entry.key,
      senderId,
      firstText,
      { username },
    );
    if (decision === "allow") return false;
    const denyMsg = this.aclMessage(decision, senderId);
    try {
      await entry.driver?.sendParts({ ...event.meta }, [
        { type: "text", text: denyMsg },
      ]);
    } catch (exc) {
      console.debug(
        `${entry.key} access denial notice could not be sent (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
    console.info(`${entry.key} access control blocked a sender`);
    return true;
  }

  private applyNoTextDebounce(
    entry: ChannelEntry,
    sessionKey: string,
    parts: ContentPart[],
  ): { process: boolean; parts: ContentPart[] } {
    const enabled = entry.config.no_text_debounce !== false;
    if (!enabled) {
      const pending = this.pendingContent.get(sessionKey) ?? [];
      this.pendingContent.delete(sessionKey);
      return { process: true, parts: [...pending, ...parts] };
    }
    const hasText = parts.some(
      (p) => p.type === "text" && p.text.trim() !== "",
    );
    const hasAudio = parts.some((p) => p.type === "audio");
    if (!hasText && !hasAudio) {
      const existing = this.pendingContent.get(sessionKey) ?? [];
      existing.push(...parts);
      this.pendingContent.set(sessionKey, existing);
      return { process: false, parts: [] };
    }
    const pending = this.pendingContent.get(sessionKey) ?? [];
    this.pendingContent.delete(sessionKey);
    return { process: true, parts: [...pending, ...parts] };
  }

  private async onInbound(
    channelKey: string,
    event: ChannelInboundEvent,
  ): Promise<void> {
    if (this.stopping) return;
    const entry = this.entries.get(channelKey);
    if (!entry) return;
    const sessionId = event.session_id || event.meta.debounce_key || "";
    const result: EnqueueResult = await this.queue.admit(
      channelKey,
      sessionId,
      0,
      event,
      {
        admissionGuard: () =>
          this.stopping || !entry.driver
            ? {
                accepted: false,
                reasonCode: "QUEUE_UNAVAILABLE",
                retryable: true,
              }
            : null,
      },
    );
    if (!result.accepted) {
      console.warn(
        `Channel ${channelKey} inbound admission rejected: ${result.reasonCode}`,
      );
    }
  }

  private async consumeBatch(
    batch: ChannelInboundEvent[],
    channelKey: string,
  ): Promise<void> {
    for (const run of splitBatchByAclIdentity(batch)) {
      const entry = this.entries.get(channelKey);
      if (!entry) continue;
      const merged = mergeEvents(run);
      const sessionKey = merged.meta.debounce_key || merged.session_id || "";
      const debounced = this.applyNoTextDebounce(
        entry,
        sessionKey,
        merged.content_parts,
      );
      if (!debounced.process) continue;
      const event: ChannelInboundEvent = {
        ...merged,
        content_parts: debounced.parts,
      };
      if (await this.accessControlGate(entry, event)) continue;
      const isGroup = event.meta.is_group === "true";
      if (
        isGroup &&
        boolOf(entry.config.require_mention) &&
        event.meta.bot_mentioned !== "true" &&
        event.meta.has_bot_command !== "true"
      ) {
        continue;
      }
      if (!this.dispatchHandler) continue;
      const route = { ...event.meta };
      // Native typing indicators where the platform has one (WeChat,
      // Discord, Telegram, Feishu reaction); drivers without the
      // optional pair are skipped.
      const typingHandle = `turn:${randomUUID()}`;
      try {
        entry.driver?.startTyping?.(typingHandle, route);
      } catch {
        // Typing is cosmetic; never block the turn on it.
      }
      try {
        await this.dispatchHandler({
          channel: channelKey,
          event,
          sessionId: event.session_id,
          route,
          reply: async (parts) => {
            await entry.driver?.sendParts(route, parts);
          },
        });
      } finally {
        await entry.driver?.finishTyping?.(typingHandle).catch(() => undefined);
      }
    }
  }

  /** Plain-text send by (user_id, session_id): the route carries
   * session/user ids and drivers resolve their native target from
   * them. */
  async sendText(args: {
    channel: string;
    userId: string;
    sessionId: string;
    text: string;
    meta?: Record<string, unknown>;
  }): Promise<void> {
    const entry = this.entries.get(args.channel.toLowerCase());
    if (!entry?.driver) {
      if (
        args.channel.toLowerCase() === "console" &&
        this.deps.consolePushAppend
      ) {
        const text = args.text.trim();
        if (
          text &&
          args.sessionId &&
          args.meta?.["suppress_console_push"] !== true
        ) {
          this.deps.consolePushAppend(args.sessionId, text);
        }
        return;
      }
      throw new Error(`channel not found: ${args.channel}`);
    }
    const route: Record<string, string> = {
      session_id: args.sessionId,
      user_id: args.userId,
    };
    for (const [k, v] of Object.entries(args.meta ?? {})) {
      if (typeof v === "string") route[k] = v;
    }
    console.info(
      `channel send_text: channel=${entry.key} chars=${args.text.length}`,
    );
    await entry.driver.sendParts(route, [
      { type: "text", text: args.text } as ContentPart,
    ]);
  }

  /** Only completed message events are delivered, converted through
   * the channel renderer, followed by at most one fallback/omission
   * notice per turn (console excluded). */
  async sendEvent(args: {
    channel: string;
    userId: string;
    sessionId: string;
    event: unknown;
    meta?: Record<string, unknown>;
    dispatched?: Record<string, unknown>;
  }): Promise<void> {
    const entry = this.entries.get(args.channel.toLowerCase());
    if (!entry?.driver) {
      if (
        args.channel.toLowerCase() === "console" &&
        this.deps.consolePushAppend
      ) {
        const ev =
          args.event !== null &&
          typeof args.event === "object" &&
          !Array.isArray(args.event)
            ? (args.event as Record<string, unknown>)
            : null;
        if (
          ev &&
          ev["object"] === "message" &&
          ev["status"] === "completed" &&
          args.sessionId &&
          args.meta?.["suppress_console_push"] !== true
        ) {
          const parts = messageToParts(
            ev,
            defaultRenderStyle(displayConfigFromConfig({})),
          );
          const body = parts
            .map((p) =>
              p.type === "text" && typeof p.text === "string" ? p.text : "",
            )
            .filter(Boolean)
            .join("\n")
            .trim();
          if (body) this.deps.consolePushAppend(args.sessionId, body);
        }
        return;
      }
      throw new Error(`channel not found: ${args.channel}`);
    }
    const mergedMeta: Record<string, unknown> = { ...(args.meta ?? {}) };
    mergedMeta["session_id"] = args.sessionId;
    mergedMeta["user_id"] = args.userId;
    const botPrefix =
      typeof entry.config["bot_prefix"] === "string"
        ? (entry.config["bot_prefix"] as string)
        : "";
    if (botPrefix && !("bot_prefix" in mergedMeta))
      mergedMeta["bot_prefix"] = botPrefix;
    const route: Record<string, string> = {};
    for (const [k, v] of Object.entries(mergedMeta)) {
      if (typeof v === "string") route[k] = v;
    }
    const event =
      args.event !== null &&
      typeof args.event === "object" &&
      !Array.isArray(args.event)
        ? (args.event as Record<string, unknown>)
        : null;
    if (
      !event ||
      event["object"] !== "message" ||
      event["status"] !== "completed"
    )
      return;
    const style = defaultRenderStyle(displayConfigFromConfig(entry.config));
    const parts = messageToParts(event, style);
    if (parts.length > 0) await entry.driver.sendParts(route, parts);
    if (entry.key === "console") return;
    const notices = modelFallbackNotices(event);
    let omitted = mediaOmittedNotice(event);
    if (omitted && args.dispatched) {
      if (args.dispatched["media_omission_sent"]) omitted = "";
      else args.dispatched["media_omission_sent"] = true;
    }
    if (omitted) notices.push(omitted);
    if (notices.length > 0) {
      await entry.driver.sendParts(route, [
        { type: "text", text: notices.join("\n") } as ContentPart,
      ]);
    }
  }

  async sendTo(
    channelKey: string,
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    const entry = this.entries.get(channelKey);
    if (!entry?.driver) {
      throw new Error(`Channel not found: ${channelKey}`);
    }
    await entry.driver.sendParts(route, parts);
  }
}
