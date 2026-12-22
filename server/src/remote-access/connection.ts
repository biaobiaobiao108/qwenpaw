// Port of remote_access/connection.py: ticket acquisition plus the
// reconnect supervisor. Bun has no asyncio cancellation; transport
// close() resolves the run promise and the supervisor checks its
// stopped flag, with an isCancelled probe after the ticket request
// so a stop during ticket fetch cannot open a socket afterwards.
import { PlatformRelayClient, RelayPlatformError } from "./platform-client.ts";
import {
  RelayNodeTransport,
  RelaySocketClosedError,
} from "./node-transport.ts";
import {
  keyPairOf,
  type RelayNodeState,
  type RelayNodeStore,
} from "./store.ts";

export type TransportErrorReason =
  "authorization" | "network" | "service" | "closed" | "unknown";

export interface TransportErrorShape {
  reason: TransportErrorReason;
  occurred_at: number;
}

export class TransportError implements TransportErrorShape {
  readonly reason: TransportErrorReason;
  readonly occurred_at: number;

  constructor(reason: TransportErrorReason, occurredAt: number) {
    this.reason = reason;
    this.occurred_at = occurredAt;
  }

  static fromException(err: unknown): TransportError {
    let reason: TransportErrorReason;
    if (err instanceof RelayPlatformError) {
      if ([401, 403, 404].includes(err.statusCode)) {
        reason = "authorization";
      } else if (err.cause !== undefined || err.statusCode === 503) {
        // platform-client wraps fetch failures with status 503 and
        // the original error as cause, mirroring Python's
        // httpx.RequestError __cause__ check.
        reason = "network";
      } else {
        reason = "service";
      }
    } else if (err instanceof RelaySocketClosedError) {
      reason = "closed";
    } else if (err instanceof TypeError) {
      // Bun fetch/socket failures surface as TypeError.
      reason = "network";
    } else {
      reason = "unknown";
    }
    return new TransportError(reason, Date.now() / 1000);
  }
}

export class RelayNodeConnectionService {
  private readonly store: RelayNodeStore;
  private readonly transport: RelayNodeTransport;
  private readonly isCancelled: () => boolean;

  constructor(
    store: RelayNodeStore,
    transport: RelayNodeTransport,
    opts: { isCancelled?: () => boolean } = {},
  ) {
    this.store = store;
    this.transport = transport;
    this.isCancelled = opts.isCancelled ?? (() => false);
  }

  get connected(): boolean {
    return this.transport.connected;
  }

  get connectedAt(): number {
    return this.transport.connectedAt;
  }

  async connectOnce(): Promise<void> {
    const { ticket, state } = await this.store.mutationLock.run(async () => {
      const loaded = this.store.load();
      if (loaded === null || loaded.registeredNode === null) {
        throw new Error("QwenPaw is not registered with Platform Relay");
      }
      const client = new PlatformRelayClient(loaded.platformUrl);
      const connectTicket = await client.createNodeConnectTicket(
        loaded.registeredNode,
        keyPairOf(loaded),
      );
      const registered = {
        ...loaded.registeredNode,
        dpopNonce: connectTicket.nextCredentialDpopNonce,
      };
      const updated: RelayNodeState = {
        ...loaded,
        registeredNode: registered,
      };
      this.store.save(updated);
      return { ticket: connectTicket, state: updated };
    });
    if (this.isCancelled()) {
      throw new RelaySocketClosedError();
    }
    await this.transport.run({
      websocketUrl: ticket.websocketUrl,
      ticket: ticket.token,
      dpopNonce: ticket.dpopNonce,
      keyPair: keyPairOf(state),
      nodeId: state.registeredNode!.nodeId,
    });
  }
}

type SupervisorStatus =
  "stopped" | "connecting" | "reconnecting" | "authorization_required";

export class RelayNodeSupervisor {
  private readonly connection: RelayNodeConnectionService;
  private readonly jitter: (delay: number) => number;
  private readonly transport: RelayNodeTransport | null;
  private retryResolve: (() => void) | null = null;
  private task: Promise<void> | null = null;
  private stopped = true;
  private currentStatus: SupervisorStatus = "stopped";
  private failure: TransportError | null = null;

  constructor(
    connection: RelayNodeConnectionService,
    opts: {
      jitter?: (delay: number) => number;
      transport?: RelayNodeTransport | null;
    } = {},
  ) {
    this.connection = connection;
    this.jitter =
      opts.jitter ?? ((delay: number) => delay * (0.8 + Math.random() * 0.4));
    this.transport = opts.transport ?? null;
  }

  get status(): string {
    if (this.connection.connected) return "online";
    return this.currentStatus;
  }

  get transportError(): TransportError | null {
    return this.connection.connected ? null : this.failure;
  }

  retryNow(): void {
    if (this.status === "reconnecting") {
      this.retryResolve?.();
    }
  }

  start(): void {
    if (this.task !== null) return;
    this.stopped = false;
    const run = this.runLoop();
    this.task = run;
    const clear = () => {
      if (this.task === run) this.task = null;
    };
    void run.then(clear, clear);
  }

  async stop(): Promise<void> {
    const task = this.task;
    this.stopped = true;
    this.task = null;
    this.retryResolve?.();
    // Closing the socket resolves connectOnce; the loop then sees
    // stopped and exits without recording a failure.
    this.transport?.close();
    if (task !== null) {
      await task.catch(() => undefined);
    }
    this.currentStatus = "stopped";
    this.failure = null;
  }

  private async waitForRetry(delay: number): Promise<void> {
    let resolveRetry: () => void = () => undefined;
    const retryPromise = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });
    this.retryResolve = resolveRetry;
    try {
      // Python delays are seconds; Bun.sleep takes milliseconds.
      await Promise.race([retryPromise, Bun.sleep(Math.max(0, delay * 1000))]);
    } finally {
      this.retryResolve = null;
    }
  }

  private async runLoop(): Promise<void> {
    let delay = 1.0;
    for (;;) {
      if (this.stopped) return;
      const attemptStarted = performance.now();
      try {
        this.currentStatus = "connecting";
        await this.connection.connectOnce();
        if (this.stopped) return;
        this.failure = null;
        this.currentStatus = "reconnecting";
        delay = 1.0;
      } catch (err) {
        if (this.stopped) return;
        this.failure = TransportError.fromException(err);
        if (this.failure.reason === "authorization") {
          this.currentStatus = "authorization_required";
          delay = 30.0;
        } else {
          this.currentStatus = "reconnecting";
          if (this.connection.connectedAt >= attemptStarted) {
            delay = 1.0;
          }
        }
        if (!(err instanceof RelayPlatformError)) {
          const status =
            err instanceof Error && "status" in err
              ? String((err as { status: unknown }).status)
              : null;
          const closeCode =
            err instanceof RelaySocketClosedError ? "closed" : null;
          console.warn(
            `Relay connection failed: ${err instanceof Error ? err.constructor.name : typeof err}, status=${status}, close_code=${closeCode}`,
          );
        }
      }
      await this.waitForRetry(this.jitter(delay));
      delay = Math.min(delay * 2, 30.0);
    }
  }
}
