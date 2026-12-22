// Port of remote_access/runtime.py: lifecycle-owned Platform
// connection for one Runtime. Python's store defaults to
// secret_dir/platform-node.json with module-level Fernet fns; the
// TS store takes a SecretStore, injected by start.ts.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SecretStore } from "../security/secret-store.ts";
import {
  RelayNodeConnectionService,
  RelayNodeSupervisor,
} from "./connection.ts";
import { RelayEnrollmentService } from "./enrollment.ts";
import { RelayNodeTransport } from "./node-transport.ts";
import { RelayLocalApi, type RuntimeEndpoint } from "./operation-dispatcher.ts";
import { RelayRuns } from "./run-state.ts";
import {
  RelayNodeStateError,
  RelayNodeStore,
  type RelayNodeState,
} from "./store.ts";

type JsonRecord = Record<string, unknown>;

export class PlatformRuntimeConnection {
  readonly store: RelayNodeStore;
  readonly account: RelayEnrollmentService;
  readonly runs: RelayRuns;
  readonly supervisor: RelayNodeSupervisor;
  private readonly localApi: RelayLocalApi;
  private closing: Promise<void> | null = null;

  constructor(
    secretDir: string,
    secrets: SecretStore,
    endpoint: RuntimeEndpoint,
    opts: { store?: RelayNodeStore; runs?: RelayRuns } = {},
  ) {
    this.store =
      opts.store ??
      new RelayNodeStore(join(secretDir, "platform-node.json"), secrets);
    this.account = new RelayEnrollmentService(this.store);
    this.runs = opts.runs ?? new RelayRuns();
    this.localApi = new RelayLocalApi(endpoint);
    const transport = new RelayNodeTransport(this.localApi.dispatcher(), {
      runs: this.runs,
      syncRuns: null,
    });
    const connection = new RelayNodeConnectionService(this.store, transport, {
      isCancelled: () => this.closing !== null,
    });
    this.supervisor = new RelayNodeSupervisor(connection, { transport });
  }

  async start(): Promise<void> {
    await this.store.mutationLock.run(async () => {
      let state: RelayNodeState | null;
      try {
        state = this.store.load();
      } catch (err) {
        if (err instanceof RelayNodeStateError) {
          const causeName =
            err.cause instanceof Error
              ? err.cause.constructor.name
              : typeof err.cause;
          console.warn(`Cannot restore Platform binding: ${causeName}`);
          return;
        }
        throw err;
      }
      if (
        state !== null &&
        state.registeredNode !== null &&
        this.closing === null
      ) {
        this.supervisor.start();
      }
    });
  }

  async disconnect(): Promise<boolean> {
    let state: RelayNodeState | null = null;
    // Python closes inside the lock and relies on task
    // cancellation to interrupt a connectOnce waiting for the
    // lock; TS cannot cancel that wait, so close first.
    await this.close();
    await this.store.mutationLock.run(async () => {
      this.account.cancelLogin();
      try {
        state = this.store.load();
      } catch (err) {
        if (err instanceof RelayNodeStateError) {
          this.store.quarantine();
          return;
        }
        throw err;
      }
      if (existsSync(this.store.path)) {
        rmSync(this.store.path, { force: true });
      }
    });
    return await this.account.revokeBinding(state);
  }

  async close(): Promise<void> {
    if (this.closing === null) {
      this.closing = this.closeTransport();
      const clear = () => {
        this.closing = null;
      };
      void this.closing.then(clear, clear);
    }
    await this.closing;
  }

  private async closeTransport(): Promise<void> {
    try {
      await this.supervisor.stop();
    } finally {
      await this.localApi.close();
    }
  }

  async mobileLogin(): Promise<JsonRecord> {
    const status = await this.account.status();
    if (!status.node_id || !status.platform_url) {
      throw new Error("Bind this QwenPaw to Platform first");
    }
    const result: JsonRecord = {
      ...(await this.account.accountRequest(
        "POST",
        "/api/v1/qwenpaw-web/login-requests",
        { node_id: status.node_id },
      )),
    };
    const ticket = result["ticket"];
    delete result["ticket"];
    const query = new URLSearchParams({
      node_id: status.node_id,
    }).toString();
    result["url"] =
      `${status.platform_url}/m/?${query}#ticket=${String(ticket)}`;
    return result;
  }
}
