// Port of remote_access/store.py: protected persistence for a
// self-hosted Relay node identity. Secrets go through the
// SecretStore Fernet implementation (byte-compatible with Python).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SecretStore } from "../security/secret-store.ts";
import { RelayKeyPair } from "./identity.ts";
import type { PlatformSession, RegisteredNode } from "./platform-client.ts";

export class RelayNodeStateError extends Error {
  cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

export interface RelayNodeState {
  platformUrl: string;
  qwenpawId: string;
  name: string;
  privateKey: Uint8Array;
  registeredNode: RegisteredNode | null;
  accountId: string | null;
  accountName: string | null;
  session: PlatformSession | null;
  runtimeId: string | null;
}

export function keyPairOf(state: RelayNodeState): RelayKeyPair {
  return RelayKeyPair.fromPrivateBytes(state.privateKey);
}

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Simple async mutex mirroring asyncio.Lock for mutation sections.
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export class RelayNodeStore {
  readonly path: string;
  readonly mutationLock = new AsyncMutex();
  private readonly secrets: SecretStore;

  constructor(path: string, secrets: SecretStore) {
    this.path = path;
    this.secrets = secrets;
  }

  load(): RelayNodeState | null {
    if (!existsSync(this.path)) return null;
    try {
      const payload = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      return this.decode(payload);
    } catch (err) {
      throw new RelayNodeStateError(
        "Cannot read the local Platform binding. Disconnect it and " +
          "connect again.",
        err,
      );
    }
  }

  private decode(payload: unknown): RelayNodeState {
    if (!isRecord(payload)) {
      throw new Error("Relay node state must be a JSON object");
    }
    const registered = payload["registered_node"];
    const session = payload["session"];
    if (
      (registered !== null &&
        registered !== undefined &&
        !isRecord(registered)) ||
      (session !== null && session !== undefined && !isRecord(session))
    ) {
      throw new Error("Invalid Relay node credentials");
    }
    const privateKeyB64 = this.readSecret(payload, "private_key");
    const privateKey = Buffer.from(
      privateKeyB64.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    );
    if (privateKey.length !== 32) {
      throw new Error("Invalid Ed25519 private key");
    }
    return {
      platformUrl: requiredString(payload, "platform_url"),
      qwenpawId: requiredString(payload, "qwenpaw_id"),
      name: requiredString(payload, "name"),
      privateKey: new Uint8Array(privateKey),
      accountId: optionalString(payload, "account_id"),
      accountName: optionalString(payload, "account_name"),
      runtimeId: optionalString(payload, "runtime_id"),
      session: isRecord(session)
        ? {
            userId: requiredString(session, "user_id"),
            displayName: requiredString(session, "display_name"),
            accessToken: this.readSecret(session, "access_token"),
            refreshToken: this.readSecret(session, "refresh_token"),
            expiresAt: expiry(session),
          }
        : null,
      registeredNode: isRecord(registered)
        ? {
            nodeId: requiredString(registered, "node_id"),
            credential: this.readSecret(registered, "credential"),
            dpopNonce: requiredString(registered, "dpop_nonce"),
            credentialGeneration: requiredNonNegativeInt(
              registered,
              "credential_generation",
            ),
          }
        : null,
    };
  }

  private readSecret(payload: JsonRecord, name: string): string {
    const value = requiredString(payload, name);
    const plaintext = this.secrets.decrypt(value);
    if (plaintext === value && this.secrets.isEncrypted(value)) {
      throw new Error("Cannot decrypt the Relay node credential");
    }
    return plaintext;
  }

  quarantine(): void {
    const suffix = `.${crypto.randomUUID().replace(/-/g, "")}.corrupt`;
    renameSync(this.path, `${this.path}${suffix}`);
  }

  save(state: RelayNodeState): void {
    let session: JsonRecord | null = null;
    if (state.session !== null) {
      session = {
        user_id: state.session.userId,
        display_name: state.session.displayName,
        access_token: this.secrets.encrypt(state.session.accessToken),
        refresh_token: this.secrets.encrypt(state.session.refreshToken),
        expires_at: state.session.expiresAt,
      };
    }
    let registered: JsonRecord | null = null;
    if (state.registeredNode !== null) {
      registered = {
        node_id: state.registeredNode.nodeId,
        credential: this.secrets.encrypt(state.registeredNode.credential),
        dpop_nonce: state.registeredNode.dpopNonce,
        credential_generation: state.registeredNode.credentialGeneration,
      };
    }
    writeJsonAtomicSync600(this.path, {
      version: 1,
      platform_url: state.platformUrl,
      qwenpaw_id: state.qwenpawId,
      name: state.name,
      private_key: this.secrets.encrypt(
        Buffer.from(state.privateKey).toString("base64url"),
      ),
      registered_node: registered,
      account_id: state.accountId,
      account_name: state.accountName,
      session,
      runtime_id: state.runtimeId,
    });
  }

  static create(args: {
    platformUrl: string;
    qwenpawId: string;
    name: string;
  }): RelayNodeState {
    const keyPair = RelayKeyPair.generate();
    return {
      platformUrl: args.platformUrl,
      qwenpawId: args.qwenpawId,
      name: args.name,
      privateKey: keyPair.privateBytes(),
      registeredNode: null,
      accountId: null,
      accountName: null,
      session: null,
      runtimeId: null,
    };
  }

  static defaultPath(secretDir: string): string {
    return join(secretDir, "platform-node.json");
  }
}

function requiredString(payload: JsonRecord, name: string): string {
  const v = payload[name];
  if (typeof v !== "string" || !v) {
    throw new Error(`Relay node state is missing ${name}`);
  }
  return v;
}

function optionalString(payload: JsonRecord, name: string): string | null {
  const v = payload[name];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") {
    throw new Error(`Invalid Relay node state field ${name}`);
  }
  return v;
}

function expiry(payload: JsonRecord): number {
  const v = payload["expires_at"];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error("Invalid Relay session expiry");
  }
  return v;
}

function requiredNonNegativeInt(payload: JsonRecord, name: string): number {
  const v = payload[name];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`Invalid Relay node state field ${name}`);
  }
  return v;
}

// Python write_json_atomic(indent=2, sort_keys=True, new_file_mode=0o600).
function writeJsonAtomicSync600(path: string, value: unknown): void {
  const dir = path.slice(0, path.lastIndexOf("/"));
  if (dir) mkdirSync(dir, { recursive: true });
  const sorted = sortKeysDeep(value);
  const text = JSON.stringify(sorted, null, 2);
  const tmp = `${path}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, text, "utf8");
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort on exotic filesystems
  }
  renameSync(tmp, path);
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      out[key] = sortKeysDeep(rec[key]);
    }
    return out;
  }
  return value;
}
