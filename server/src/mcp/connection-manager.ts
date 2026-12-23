import { createHash } from "node:crypto";
import {
  connectMcpClient,
  type McpClientConnection,
  type McpClientConnector,
  type McpToolInfo,
  type McpToolsClientDeps,
} from "./client.ts";
import type { DriverCard } from "./types.ts";

const CATALOG_CAPACITY = 32;
const FAILURE_COOLDOWN_MS = 5_000;

export interface McpConnectionManagerOptions {
  now?: () => number;
  failureCooldownMs?: number;
  capacity?: number;
  connect?: McpClientConnector;
  onToolsChanged?: (name: string) => void;
}

interface ManagedConnection {
  fingerprint: string;
  connection: McpClientConnection;
}

interface ConnectingConnection {
  fingerprint: string;
  promise: Promise<McpClientConnection>;
  controller: AbortController;
}

interface CachedTools {
  fingerprint: string;
  tools: McpToolInfo[];
}

interface FailureEntry {
  fingerprint: string;
  retryAfter: number;
  message: string;
}

function abortError(): Error {
  const error = new Error("MCP operation was cancelled");
  error.name = "AbortError";
  return error;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function waitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export class McpConnectionManager {
  private readonly now: () => number;
  private readonly failureCooldownMs: number;
  private readonly capacity: number;
  private readonly connect: McpClientConnector;
  private readonly onToolsChanged: ((name: string) => void) | undefined;
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly connecting = new Map<string, ConnectingConnection>();
  private readonly cachedTools = new Map<string, CachedTools>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly generations = new Map<string, number>();

  constructor(options: McpConnectionManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.failureCooldownMs = options.failureCooldownMs ?? FAILURE_COOLDOWN_MS;
    this.capacity = options.capacity ?? CATALOG_CAPACITY;
    this.connect = options.connect ?? connectMcpClient;
    this.onToolsChanged = options.onToolsChanged;
  }

  private generation(name: string): number {
    return this.generations.get(name) ?? 0;
  }

  private bumpGeneration(name: string): number {
    const next = this.generation(name) + 1;
    this.generations.set(name, next);
    return next;
  }

  private fingerprint(card: DriverCard, deps: McpToolsClientDeps): string {
    const credentials = Object.entries(card.credentials)
      .map(([alias, ref]) => {
        let revision: number | string;
        try {
          revision = deps.credentialStore.getVersioned(ref.ref).revision ?? 0;
        } catch {
          revision = "missing";
        }
        return [alias, ref.kind, ref.ref, revision];
      })
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    return createHash("sha256")
      .update(
        JSON.stringify({
          endpoint: card.endpoint,
          config: card.config,
          enabled: card.enabled,
          credentials,
        }),
      )
      .digest("hex");
  }

  private cacheTools(name: string, entry: CachedTools): void {
    this.cachedTools.delete(name);
    if (this.cachedTools.size >= this.capacity) {
      const oldest = this.cachedTools.keys().next().value;
      if (oldest !== undefined) this.cachedTools.delete(oldest);
    }
    this.cachedTools.set(name, entry);
  }

  private closeQuietly(connection: McpClientConnection): void {
    void connection.close().catch(() => undefined);
  }

  private async getConnection(
    card: DriverCard,
    deps: McpToolsClientDeps,
    fingerprint: string,
  ): Promise<McpClientConnection> {
    const name = card.name;
    const existing = this.connections.get(name);
    if (existing) {
      if (
        existing.fingerprint === fingerprint &&
        !existing.connection.isClosed()
      ) {
        return existing.connection;
      }
      this.connections.delete(name);
      this.closeQuietly(existing.connection);
    }
    const pending = this.connecting.get(name);
    if (pending) {
      if (pending.fingerprint === fingerprint) return pending.promise;
      this.bumpGeneration(name);
      pending.controller.abort();
      this.connecting.delete(name);
      void pending.promise
        .then((connection) => connection.close())
        .catch(() => undefined);
    }
    const generation = this.generation(name);
    const controller = new AbortController();
    let connection: McpClientConnection | null = null;
    const promise = this.connect(
      card,
      {
        credentialStore: deps.credentialStore,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      },
      {
        onToolsChanged: () => {
          if (this.generation(name) !== generation) return;
          this.cachedTools.delete(name);
          this.failures.delete(name);
          try {
            this.onToolsChanged?.(name);
          } catch (exc) {
            console.warn(
              `MCP tool list changed for '${name}', but runtime reload failed: ${exc instanceof Error ? exc.message : String(exc)}`,
            );
          }
        },
        onClosed: () => {
          if (
            connection &&
            this.connections.get(name)?.connection === connection
          ) {
            this.connections.delete(name);
          }
        },
      },
      controller.signal,
    )
      .then((connected) => {
        connection = connected;
        if (this.generation(name) !== generation) {
          this.closeQuietly(connected);
          throw new Error("MCP configuration changed");
        }
        this.connections.set(name, { fingerprint, connection: connected });
        return connected;
      })
      .finally(() => {
        if (this.connecting.get(name)?.promise === promise) {
          this.connecting.delete(name);
        }
      });
    this.connecting.set(name, { fingerprint, promise, controller });
    return promise;
  }

  async listTools(
    card: DriverCard,
    deps: McpToolsClientDeps,
    opts: { forceRefresh?: boolean; throwOnError?: boolean } = {},
  ): Promise<McpToolInfo[]> {
    if (deps.signal?.aborted) throw abortError();
    const name = card.name;
    const fingerprint = this.fingerprint(card, deps);
    const now = this.now();
    const failure = this.failures.get(name);
    const coolingDown =
      failure?.fingerprint === fingerprint && now < failure.retryAfter;
    if (!opts.forceRefresh && coolingDown) {
      const cached = this.cachedTools.get(name);
      if (cached?.fingerprint === fingerprint) return cached.tools.slice();
      throw new Error(
        `MCP tool discovery for '${name}' is cooling down: ${failure?.message ?? "previous failure"}`,
      );
    }
    try {
      const connection = await waitWithSignal(
        this.getConnection(card, deps, fingerprint),
        deps.signal,
      );
      const tools = await connection.listTools({
        forceRefresh: opts.forceRefresh,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      this.cacheTools(name, { fingerprint, tools });
      this.failures.delete(name);
      return tools.slice();
    } catch (error) {
      const err = asError(error);
      if (deps.signal?.aborted || err.name === "AbortError") {
        throw abortError();
      }
      this.failures.set(name, {
        fingerprint,
        retryAfter: this.now() + this.failureCooldownMs,
        message: err.message,
      });
      const cached = this.cachedTools.get(name);
      if (!opts.throwOnError && cached?.fingerprint === fingerprint) {
        return cached.tools.slice();
      }
      throw err;
    }
  }

  async callTool(
    card: DriverCard,
    name: string,
    input: Record<string, unknown>,
    deps: McpToolsClientDeps,
  ): Promise<Record<string, unknown>> {
    if (deps.signal?.aborted) throw abortError();
    const fingerprint = this.fingerprint(card, deps);
    const connection = await waitWithSignal(
      this.getConnection(card, deps, fingerprint),
      deps.signal,
    );
    return connection.callTool(name, input, deps.signal);
  }

  invalidate(cardName: string): void {
    this.bumpGeneration(cardName);
    const existing = this.connections.get(cardName);
    if (existing) {
      this.connections.delete(cardName);
      this.closeQuietly(existing.connection);
    }
    const pending = this.connecting.get(cardName);
    if (pending) {
      pending.controller.abort();
      this.connecting.delete(cardName);
      void pending.promise
        .then((connection) => connection.close())
        .catch(() => undefined);
    }
    this.cachedTools.delete(cardName);
    this.failures.delete(cardName);
  }

  async closeAll(): Promise<void> {
    const names = new Set([
      ...this.connections.keys(),
      ...this.connecting.keys(),
      ...this.cachedTools.keys(),
      ...this.failures.keys(),
    ]);
    const closing: Promise<void>[] = [];
    for (const name of names) {
      this.bumpGeneration(name);
      const existing = this.connections.get(name);
      if (existing) {
        closing.push(existing.connection.close().catch(() => undefined));
      }
    }
    for (const pending of this.connecting.values()) {
      pending.controller.abort();
      closing.push(
        pending.promise
          .then((connection) => connection.close())
          .catch(() => undefined),
      );
    }
    this.connections.clear();
    this.connecting.clear();
    this.cachedTools.clear();
    this.failures.clear();
    await Promise.all(closing);
  }
}
