// Reload is an injected best-effort hook; tools/list connects
// directly via client.ts. Commit CAS is expected-card equality
// plus credential revision compare over the sync stores.
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChatsStore } from "../chats/store";
import type { ChatSpec } from "../chats/models";
import type { SecretStore } from "../security/secret-store";
import {
  cardsEqual,
  cloneCard,
  type CredentialRecord,
  type DriverCard,
} from "./types";
import {
  CredentialNotFoundError,
  CredentialStore,
  DriverCardStore,
} from "./stores";
import {
  attachMcpOauthCredential,
  buildMcpClientInfoPayload,
  buildMcpCredentialRecord,
  buildMcpDriverCard,
  mcpCredentialRef,
  mcpOauthAlias,
  mcpOauthCredentialRef,
  OAUTH_CREDENTIAL_ALIAS,
  OAUTH_TOKEN_FIELDS,
  STATIC_CREDENTIAL_ALIAS,
  type McpClientData,
} from "./card-builder";
import {
  driverPolicyFromMcpAccessUpdate,
  mcpAccessPolicyFromCard,
  type McpAccessPolicy,
} from "./policy";
import { type McpToolInfo, type McpToolsClientDeps } from "./client";
import { McpHttpError } from "./errors";
import { McpConnectionManager } from "./connection-manager.ts";

export { McpHttpError };
export type { McpClientData };

const MCP_PROTOCOL = "mcp";
const CREDENTIAL_OWNER = "mcp-config-static";
const OAUTH_CANDIDATE_OWNER = "mcp-oauth-attempt";
const CREDENTIAL_TTL_SECONDS = 600;
const RESERVED_KEY_PREFIXES = [
  "access-principals/",
  "tools/",
  "toggle/",
  "oauth/",
  "policy/",
];

export interface McpConfigServiceOpts {
  workspaceDir: string;
  secretStore: SecretStore;
  cardStore?: DriverCardStore;
  credentialStore?: CredentialStore;
  reloadDriver?: (name: string) => void;
  listToolsImpl?: (card: DriverCard) => Promise<McpToolInfo[]>;
  connectionManager?: McpConnectionManager;
  chatsLoader?: () => ChatSpec[];
  fetchFn?: typeof fetch;
}

export interface McpAccessPrincipalOption {
  source_type: string;
  source_value: string;
  subject_type: string;
  subject_value: string;
  label: string;
  chat_id: string;
  chat_name: string;
  session_id: string;
  updated_at: string | null;
}

export function validateClientKey(clientKey: string): void {
  const lower = clientKey.toLowerCase();
  for (const prefix of RESERVED_KEY_PREFIXES) {
    if (lower === prefix.slice(0, -1) || lower.startsWith(prefix)) {
      throw new McpHttpError(
        400,
        `MCP client key must not start with reserved prefix '${prefix}'. Please choose a different key.`,
      );
    }
  }
}

export function normalizeMcpDisplayName(
  name: string,
  fallback: string,
): string {
  const value = String(name ?? "").trim();
  return value || fallback;
}

function displayNameKey(value: string): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function cardDisplayName(card: DriverCard): string {
  return normalizeMcpDisplayName(
    String(card.config.display_name ?? ""),
    card.name,
  );
}

function uuid32(): string {
  return randomUUID().replace(/-/g, "");
}

function versionedStaticCredential(
  record: CredentialRecord,
  clientKey: string,
): CredentialRecord {
  return {
    ...record,
    ref: `${mcpCredentialRef(clientKey)}/static/${uuid32()}`,
    meta: {
      ...record.meta,
      candidate_owner: CREDENTIAL_OWNER,
      candidate_source: clientKey,
      candidate_expires_at: Date.now() / 1000 + CREDENTIAL_TTL_SECONDS,
    },
  };
}

export function versionedOAuthCredential(
  record: CredentialRecord,
  clientKey: string,
): CredentialRecord {
  return {
    ...record,
    ref: `${mcpOauthCredentialRef(clientKey)}/${uuid32()}`,
    meta: {
      ...record.meta,
      candidate_owner: OAUTH_CANDIDATE_OWNER,
      candidate_source: clientKey,
      candidate_expires_at: Date.now() / 1000 + CREDENTIAL_TTL_SECONDS,
    },
  };
}

function credentialContext(card: DriverCard): string {
  const endpoint = card.endpoint;
  const credentialSpecs = (section: string) => {
    const raw = endpoint[section];
    const out: Record<string, unknown> = {};
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      for (const [name, spec] of Object.entries(raw)) {
        if (
          typeof spec === "object" &&
          spec !== null &&
          (spec as Record<string, unknown>).source === "credential"
        ) {
          out[name] = spec;
        }
      }
    }
    return out;
  };
  return JSON.stringify([
    {
      transport: endpoint.transport ?? null,
      url: endpoint.url ?? null,
      command: endpoint.command ?? null,
      args: endpoint.args ?? null,
      cwd: endpoint.cwd ?? null,
    },
    { headers: credentialSpecs("headers"), env: credentialSpecs("env") },
    card.credentials,
  ]);
}

export class McpConfigService {
  readonly workspaceDir: string;
  readonly cardStore: DriverCardStore;
  readonly credentialStore: CredentialStore;
  private readonly reloadDriver: ((name: string) => void) | undefined;
  private readonly listToolsImpl:
    ((card: DriverCard) => Promise<McpToolInfo[]>) | undefined;
  private readonly connections: McpConnectionManager;
  private readonly chatsLoader: (() => ChatSpec[]) | undefined;
  private readonly fetchFn: typeof fetch | undefined;

  constructor(opts: McpConfigServiceOpts) {
    this.workspaceDir = opts.workspaceDir;
    this.cardStore =
      opts.cardStore ?? new DriverCardStore(join(opts.workspaceDir, "drivers"));
    this.credentialStore =
      opts.credentialStore ??
      new CredentialStore(
        join(opts.workspaceDir, "credentials.yaml"),
        opts.secretStore,
      );
    this.reloadDriver = opts.reloadDriver;
    this.listToolsImpl = opts.listToolsImpl;
    this.connections =
      opts.connectionManager ??
      new McpConnectionManager({
        ...(this.reloadDriver ? { onToolsChanged: this.reloadDriver } : {}),
      });
    this.chatsLoader = opts.chatsLoader;
    this.fetchFn = opts.fetchFn;
  }

  loadCard(clientKey: string): DriverCard {
    let path: string | null;
    try {
      path = this.cardStore.storedPath(clientKey);
    } catch {
      throw new McpHttpError(404, `MCP client '${clientKey}' not found`);
    }
    if (path === null) {
      throw new McpHttpError(404, `MCP client '${clientKey}' not found`);
    }
    let card: DriverCard;
    try {
      card = this.cardStore.loadPath(path);
    } catch {
      throw new McpHttpError(404, `MCP client '${clientKey}' not found`);
    }
    if (card.protocol !== MCP_PROTOCOL) {
      throw new McpHttpError(404, `MCP client '${clientKey}' not found`);
    }
    return card;
  }

  listCards(): DriverCard[] {
    return this.cardStore.listCards(MCP_PROTOCOL);
  }

  runtimeCards(): DriverCard[] {
    return this.listCards().filter((card) => card.enabled);
  }

  runtimeClientDeps(): McpToolsClientDeps {
    return {
      credentialStore: this.credentialStore,
      manager: this.connections,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    };
  }

  close(): Promise<void> {
    return this.connections.closeAll();
  }

  private staticRefOf(card: DriverCard): string | null {
    const direct = card.credentials[STATIC_CREDENTIAL_ALIAS];
    if (direct) return direct.ref;
    for (const ref of Object.values(card.credentials)) {
      if (ref.kind === "static") return ref.ref;
    }
    return null;
  }

  buildInfoFromCard(card: DriverCard): Record<string, unknown> {
    const staticRef = this.staticRefOf(card);
    const credential =
      staticRef !== null && !staticRef.startsWith("env:")
        ? this.credentialStore.getOptional(staticRef)
        : this.credentialStore.getOptional(staticRef ?? "");
    const oauth = this.savedOauthRecords(card);
    const payload = buildMcpClientInfoPayload({
      card,
      credential,
      oauthCredential: oauth.record,
    });
    if (oauth.canRevoke) {
      const status =
        typeof payload.oauth_status === "object" &&
        payload.oauth_status !== null
          ? (payload.oauth_status as Record<string, unknown>)
          : {};
      payload.oauth_status = { ...status, can_revoke: true };
    }
    return payload;
  }

  savedOauthRecords(card: DriverCard): {
    record: CredentialRecord | null;
    canRevoke: boolean;
  } {
    const alias = mcpOauthAlias(card);
    if (alias !== null) {
      const ref = card.credentials[alias]?.ref;
      return {
        record: ref ? this.credentialStore.getOptional(ref) : null,
        canRevoke: true,
      };
    }
    const legacy = this.credentialStore.getOptional(
      mcpOauthCredentialRef(card.name),
    );
    const canRevoke =
      legacy !== null &&
      legacy.kind === "oauth2_auth_code" &&
      [...OAUTH_TOKEN_FIELDS].some((field) => field in legacy.secrets);
    return { record: null, canRevoke };
  }

  listClients(): Record<string, unknown>[] {
    return this.listCards().map((card) => this.buildInfoFromCard(card));
  }

  cleanupCredentials(discardedRefs: Set<string> = new Set()): void {
    try {
      this.credentialStore.cleanupCandidates({
        owner: CREDENTIAL_OWNER,
        nowSeconds: Date.now() / 1000,
        referenced: this.cardStore.referencedCredentialRefs(),
        discardedRefs,
      });
    } catch (exc) {
      console.warn(
        `Deferred MCP credential cleanup in workspace ${this.workspaceDir}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  private ensureDisplayNameUnique(
    displayName: string,
    clientKey: string,
  ): void {
    const desired = displayNameKey(displayName);
    for (const card of this.listCards()) {
      if (card.name === clientKey) continue;
      if (desired === displayNameKey(card.name)) {
        throw new McpHttpError(
          400,
          `MCP client name '${displayName}' conflicts with existing MCP client key '${card.name}'.`,
        );
      }
      if (desired === displayNameKey(cardDisplayName(card))) {
        throw new McpHttpError(
          400,
          `MCP client name '${displayName}' already exists for MCP client '${card.name}'.`,
        );
      }
    }
  }

  createClient(
    clientKey: string,
    client: McpClientData,
  ): Record<string, unknown> {
    this.cleanupCredentials();
    validateClientKey(clientKey);
    if (this.cardStore.storedPath(clientKey) !== null) {
      throw new McpHttpError(
        400,
        `MCP client '${clientKey}' already exists. Use PUT to update.`,
      );
    }
    this.ensureDisplayNameUnique(
      normalizeMcpDisplayName(client.name ?? "", clientKey),
      clientKey,
    );
    let credential = buildMcpCredentialRecord({
      clientKey,
      client,
      existing: null,
    });
    if (Object.keys(credential.secrets).length > 0) {
      credential = versionedStaticCredential(credential, clientKey);
    } else {
      credential = { ...credential, ref: "" };
    }
    const card = buildMcpDriverCard({
      clientKey,
      client,
      credentialRef: credential.ref,
      credentialRecord:
        Object.keys(credential.secrets).length > 0 ? credential : null,
      existing: null,
    });
    this.commit({
      card,
      record: Object.keys(credential.secrets).length > 0 ? credential : null,
      expectedCard: null,
      expectedCreds: {},
    });
    return this.buildInfoFromCard(card);
  }

  updateClient(
    clientKey: string,
    updates: McpClientData,
  ): Record<string, unknown> {
    this.cleanupCredentials();
    const existingCard = this.loadCard(clientKey);
    const bindingRef = this.staticRefOf(existingCard);
    let existingCredential: CredentialRecord | null = null;
    const expected: Record<string, number | null> = {};
    if (bindingRef !== null && !bindingRef.startsWith("env:")) {
      try {
        const versioned = this.credentialStore.getVersioned(bindingRef);
        existingCredential = versioned.record;
        expected[bindingRef] = versioned.revision;
      } catch (exc) {
        if (exc instanceof CredentialNotFoundError) {
          expected[bindingRef] = null;
        } else {
          throw exc;
        }
      }
    }
    const existingInfo = this.buildInfoFromCard(existingCard);
    const merged: Record<string, unknown> = { ...existingInfo };
    delete merged.key;
    delete merged.oauth_status;
    delete merged.access_summary;
    for (const [key, value] of Object.entries(updates)) {
      if (value !== null && value !== undefined) merged[key] = value;
    }
    const mergedClient = merged as McpClientData;
    this.ensureDisplayNameUnique(
      normalizeMcpDisplayName(mergedClient.name ?? "", clientKey),
      clientKey,
    );
    let credential = buildMcpCredentialRecord({
      clientKey,
      client: mergedClient,
      existing: existingCredential,
    });
    const fieldsSet = new Set(Object.keys(updates));
    if (
      existingCredential !== null &&
      !fieldsSet.has("headers") &&
      !fieldsSet.has("env") &&
      !fieldsSet.has("transport")
    ) {
      credential = {
        ...credential,
        public: { ...existingCredential.public },
        secrets: { ...existingCredential.secrets },
      };
    }
    let card = buildMcpDriverCard({
      clientKey,
      client: mergedClient,
      credentialRef:
        existingCredential !== null
          ? (bindingRef as string)
          : mcpCredentialRef(clientKey),
      credentialRecord: credential,
      existing: existingCard,
    });
    let recordToCommit: CredentialRecord | null = null;
    if (
      Object.keys(credential.secrets).length > 0 &&
      (existingCredential === null ||
        JSON.stringify(credential.secrets) !==
          JSON.stringify(existingCredential.secrets) ||
        JSON.stringify(credential.public) !==
          JSON.stringify(existingCredential.public) ||
        credentialContext(card) !== credentialContext(existingCard))
    ) {
      recordToCommit = versionedStaticCredential(credential, clientKey);
      card = {
        ...card,
        credentials: {
          ...card.credentials,
          [STATIC_CREDENTIAL_ALIAS]: {
            kind: recordToCommit.kind,
            ref: recordToCommit.ref,
          },
        },
      };
    }
    let clearSecrets: Record<string, string[]> | null = null;
    const updatesHeaders = updates.headers ?? {};
    const hasAuthorization = Object.keys(updatesHeaders).some(
      (name) => name.toLowerCase() === "authorization",
    );
    if (hasAuthorization && mcpOauthAlias(card) === null) {
      clearSecrets = this.oauthSecretsToClear(existingCard, expected);
    }
    const oldStaticRef = recordToCommit ? bindingRef : null;
    this.commit({
      card,
      record: recordToCommit,
      expectedCard: existingCard,
      expectedCreds: expected,
      clearSecrets,
    });
    if (
      oldStaticRef !== null &&
      oldStaticRef !== recordToCommit?.ref &&
      !oldStaticRef.startsWith("env:") &&
      !this.cardStore.referencedCredentialRefs().has(oldStaticRef)
    ) {
      this.credentialStore.delete(oldStaticRef);
    }
    return this.buildInfoFromCard(card);
  }

  oauthSecretsToClear(
    card: DriverCard,
    expected: Record<string, number | null>,
  ): Record<string, string[]> {
    const alias = mcpOauthAlias(card);
    const boundRef = alias ? (card.credentials[alias]?.ref ?? null) : null;
    const legacy = mcpOauthCredentialRef(card.name);
    const refs = new Set<string>([legacy]);
    if (boundRef) refs.add(boundRef);
    const prefix = `${legacy}/`;
    for (const ref of this.credentialStore.listRefs()) {
      if (
        ref.startsWith(prefix) &&
        /^[0-9a-f]{32}$/.test(ref.slice(prefix.length))
      ) {
        refs.add(ref);
      }
    }
    const clear: Record<string, string[]> = {};
    for (const ref of [...refs].sort()) {
      let record: CredentialRecord;
      let revision: number | null;
      try {
        const versioned = this.credentialStore.getVersioned(ref);
        record = versioned.record;
        revision = versioned.revision;
      } catch (exc) {
        if (exc instanceof CredentialNotFoundError) continue;
        throw exc;
      }
      if (
        record.kind === "oauth2_auth_code" &&
        (ref === boundRef ||
          ref === legacy ||
          record.meta.candidate_owner === OAUTH_CANDIDATE_OWNER)
      ) {
        expected[ref] = revision;
        clear[ref] = [...OAUTH_TOKEN_FIELDS];
      }
    }
    return clear;
  }

  commit(opts: {
    card: DriverCard;
    record: CredentialRecord | null;
    expectedCard: DriverCard | null;
    expectedCreds: Record<string, number | null>;
    clearSecrets?: Record<string, string[]> | null;
    reload?: boolean;
  }): void {
    const conflict = () =>
      new McpHttpError(409, "MCP configuration changed; retry the update");
    if (opts.expectedCard !== null) {
      const currentPath = this.cardStore.storedPath(opts.card.name);
      if (currentPath === null) throw conflict();
      let current: DriverCard;
      try {
        current = this.cardStore.loadPath(currentPath);
      } catch {
        throw conflict();
      }
      if (!cardsEqual(current, opts.expectedCard)) throw conflict();
    } else if (this.cardStore.storedPath(opts.card.name) !== null) {
      throw conflict();
    }
    for (const [ref, revision] of Object.entries(opts.expectedCreds)) {
      let currentRevision: number | null = null;
      try {
        currentRevision = this.credentialStore.getVersioned(ref).revision;
      } catch (exc) {
        if (!(exc instanceof CredentialNotFoundError)) throw exc;
      }
      if ((currentRevision ?? null) !== (revision ?? null)) throw conflict();
    }
    if (opts.record) {
      if (!this.credentialStore.putIfAbsent(opts.record)) throw conflict();
    }
    if (opts.expectedCard === null) {
      if (!this.cardStore.saveIfAbsent(opts.card)) {
        if (opts.record) this.credentialStore.delete(opts.record.ref);
        throw conflict();
      }
    } else {
      this.cardStore.save(opts.card);
    }
    this.connections.invalidate(opts.card.name);
    if (opts.clearSecrets && Object.keys(opts.clearSecrets).length > 0) {
      try {
        const referenced = this.cardStore.referencedCredentialRefs();
        for (const [ref, fields] of Object.entries(opts.clearSecrets)) {
          if (referenced.has(ref)) continue;
          const record = this.credentialStore.getOptional(ref);
          if (record === null) continue;
          const secrets = { ...record.secrets };
          for (const field of fields) delete secrets[field];
          if (Object.keys(secrets).length === 0) {
            this.credentialStore.delete(ref);
          } else {
            this.credentialStore.put({ ...record, secrets });
          }
        }
      } catch {
        throw new McpHttpError(
          500,
          "MCP configuration saved, but OAuth tokens could not be cleared",
        );
      }
    }
    if (opts.reload !== false && this.reloadDriver) {
      try {
        this.reloadDriver(opts.card.name);
      } catch (exc) {
        console.warn(
          `MCP source ${opts.card.name} saved; runtime refresh deferred: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
  }

  toggleClient(clientKey: string): Record<string, unknown> {
    const previous = this.loadCard(clientKey);
    const card: DriverCard = {
      ...cloneCard(previous),
      enabled: !previous.enabled,
    };
    this.commit({
      card,
      record: null,
      expectedCard: previous,
      expectedCreds: {},
    });
    return this.buildInfoFromCard(card);
  }

  deleteClient(clientKey: string): { message: string } {
    const card = this.loadCard(clientKey);
    const discarded = new Set<string>([
      ...Object.values(card.credentials).map((ref) => ref.ref),
      mcpCredentialRef(clientKey),
      mcpOauthCredentialRef(clientKey),
    ]);
    this.cardStore.delete(clientKey);
    this.connections.invalidate(clientKey);
    this.cleanupCredentials(discarded);
    return { message: `MCP client '${clientKey}' deleted successfully` };
  }

  async listTools(clientKey: string): Promise<McpToolInfo[]> {
    const card = this.loadCard(clientKey);
    if (!card.enabled) return [];
    try {
      if (this.listToolsImpl) return await this.listToolsImpl(card);
      return await this.connections.listTools(card, this.runtimeClientDeps(), {
        forceRefresh: true,
        throwOnError: true,
      });
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : String(exc);
      console.warn(
        `Failed to list tools for MCP client '${clientKey}': ${message}`,
      );
      throw new McpHttpError(
        502,
        `Failed to query tools from MCP server: ${message}`,
      );
    }
  }

  async updateToolWhitelist(
    clientKey: string,
    tools: string[] | null,
  ): Promise<McpToolInfo[]> {
    const previous = this.loadCard(clientKey);
    const card = cloneCard(previous);
    if (tools === null) {
      delete card.config.tools;
    } else {
      card.config = { ...card.config, tools };
    }
    this.commit({
      card,
      record: null,
      expectedCard: previous,
      expectedCreds: {},
      reload: false,
    });
    try {
      return await this.listTools(clientKey);
    } catch {
      return [];
    }
  }

  getPolicy(clientKey: string): McpAccessPolicy {
    return mcpAccessPolicyFromCard(this.loadCard(clientKey));
  }

  updatePolicy(clientKey: string, access: McpAccessPolicy): McpAccessPolicy {
    const previous = this.loadCard(clientKey);
    const card: DriverCard = {
      ...cloneCard(previous),
      policy: driverPolicyFromMcpAccessUpdate(previous.policy, access),
    };
    this.commit({
      card,
      record: null,
      expectedCard: previous,
      expectedCreds: {},
      reload: false,
    });
    return mcpAccessPolicyFromCard(card);
  }

  listAccessPrincipals(limit = 100): McpAccessPrincipalOption[] {
    const chats = this.chatsLoader
      ? this.chatsLoader()
      : new ChatsStore(this.workspaceDir).load().chats;
    const byIdentity = new Map<string, McpAccessPrincipalOption>();
    const timeOf = (value: string | null) => {
      if (!value) return 0;
      const parsed = Date.parse(value);
      return Number.isNaN(parsed) ? 0 : parsed;
    };
    for (const chat of chats) {
      const sourceValue = String(chat.channel ?? "").trim();
      const subjectValue = String(chat.user_id ?? "").trim();
      if (!sourceValue || !subjectValue) continue;
      const chatName = String(chat.name ?? "");
      const option: McpAccessPrincipalOption = {
        source_type: "channel",
        source_value: sourceValue,
        subject_type: "user",
        subject_value: subjectValue,
        label: chatName
          ? `${sourceValue} / ${subjectValue} (${chatName})`
          : `${sourceValue} / ${subjectValue}`,
        chat_id: String(chat.id ?? ""),
        chat_name: chatName,
        session_id: String(chat.session_id ?? ""),
        updated_at: chat.updated_at ?? null,
      };
      const key = JSON.stringify([sourceValue, subjectValue]);
      const existing = byIdentity.get(key);
      if (
        !existing ||
        timeOf(option.updated_at) >= timeOf(existing.updated_at)
      ) {
        byIdentity.set(key, option);
      }
    }
    return [...byIdentity.values()]
      .sort((a, b) => timeOf(b.updated_at) - timeOf(a.updated_at))
      .slice(0, limit);
  }

  attachOAuth(clientKey: string, record: CredentialRecord): DriverCard {
    return attachMcpOauthCredential(this.loadCard(clientKey), record.ref);
  }

  oauthAliasOf(card: DriverCard): string | null {
    return mcpOauthAlias(card);
  }

  staticCredentialAlias(): string {
    return STATIC_CREDENTIAL_ALIAS;
  }

  staticOauthAlias(): string {
    return OAUTH_CREDENTIAL_ALIAS;
  }
}

export function createMcpConfigService(
  workspaceDir: string,
  secretStore: SecretStore,
  extra?: Partial<McpConfigServiceOpts>,
): McpConfigService {
  return new McpConfigService({ workspaceDir, secretStore, ...extra });
}
