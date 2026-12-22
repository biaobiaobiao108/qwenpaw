// Sync ports of drivers/storage.py (DriverCard YAML files) and
// drivers/credentials/store.py (credentials.yaml with Fernet-sealed
// secrets and a revision watermark). Card files live at
// drivers/<protocol-path>/<name>.yaml exactly as Python writes
// them; YAML goes through Bun.YAML in both directions.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SecretStore } from "../security/secret-store.ts";
import {
  cardFromMapping,
  cardToMapping,
  validateCardName,
  type CredentialRecord,
  type DriverCard,
} from "./types.ts";
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function protocolPath(protocol: string): string[] {
  const parts = protocol
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== "..");
  if (parts.length === 0)
    throw new Error("DriverCard protocol must be non-empty");
  return parts;
}
function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
}
export class DriverCardStore {
  readonly cardsDir: string;
  constructor(cardsDir: string) {
    this.cardsDir = resolve(cardsDir);
  }
  pathFor(name: string, protocol: string): string {
    validateCardName(name);
    return join(this.cardsDir, ...protocolPath(protocol), `${name}.yaml`);
  }
  loadPath(path: string): DriverCard {
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(readFileSync(path, "utf8")) as unknown;
    } catch (exc) {
      throw new Error(
        `Failed to parse DriverCard YAML ${path}: ${String(exc)}`,
        {
          cause: exc,
        },
      );
    }
    if (!isRecord(raw)) {
      throw new Error(`DriverCard YAML must be a mapping: ${path}`);
    }
    return cardFromMapping(raw, path);
  }
  load(name: string, protocol: string): DriverCard {
    return this.loadPath(this.pathFor(name, protocol));
  }
  save(card: DriverCard): string {
    const path = this.pathFor(card.name, card.protocol);
    const serialized = Bun.YAML.stringify(cardToMapping(card));
    if (existsSync(path) && readFileSync(path, "utf8") === serialized) {
      return path;
    }
    writeFileAtomic(path, serialized as string);
    for (const stale of this.pathsForName(card.name)) {
      if (resolve(stale) !== resolve(path)) {
        try {
          unlinkSync(stale);
        } catch {
          void 0;
        }
      }
    }
    return path;
  }
  saveIfAbsent(card: DriverCard): boolean {
    if (this.pathsForName(card.name).length > 0) return false;
    writeFileAtomic(
      this.pathFor(card.name, card.protocol),
      Bun.YAML.stringify(cardToMapping(card)) as string,
    );
    return true;
  }
  delete(name: string): void {
    for (const path of this.pathsForName(name)) {
      try {
        unlinkSync(path);
      } catch {
        void 0;
      }
    }
  }
  pathsForName(name: string): string[] {
    validateCardName(name);
    return this.listPaths().filter(
      (path) => path.endsWith(`/${name}.yaml`) || path.endsWith(`/${name}.yml`),
    );
  }
  storedPath(name: string): string | null {
    return this.pathsForName(name)[0] ?? null;
  }
  listPaths(protocols?: string[]): string[] {
    if (!existsSync(this.cardsDir)) return [];
    const roots = protocols
      ? protocols.map((protocol) =>
          join(this.cardsDir, ...protocolPath(protocol)),
        )
      : [this.cardsDir];
    const out: string[] = [];
    const walk = (dir: string): void => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const path = join(dir, name);
        let stat;
        try {
          stat = statSync(path);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          if (!name.startsWith(".")) walk(path);
        } else if (
          stat.isFile() &&
          (name.endsWith(".yaml") || name.endsWith(".yml"))
        ) {
          const relParts = path.slice(this.cardsDir.length + 1).split("/");
          if (
            relParts.length >= 2 &&
            !relParts.some((part) => part.startsWith("."))
          ) {
            out.push(path);
          }
        }
      }
    };
    for (const root of roots) walk(root);
    return out.sort();
  }
  listCards(protocol?: string): DriverCard[] {
    const byName = new Map<string, DriverCard>();
    for (const path of this.listPaths()) {
      try {
        const card = this.loadPath(path);
        if (protocol !== undefined && card.protocol !== protocol) continue;
        byName.set(card.name, card);
      } catch (exc) {
        console.warn(`Failed to load DriverCard ${path}: ${String(exc)}`);
      }
    }
    return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  referencedCredentialRefs(skipPath?: string): Set<string> {
    const refs = new Set<string>();
    for (const path of this.listPaths()) {
      if (skipPath && resolve(path) === resolve(skipPath)) continue;
      try {
        const card = this.loadPath(path);
        for (const ref of Object.values(card.credentials)) refs.add(ref.ref);
      } catch {
        void 0;
      }
    }
    return refs;
  }
}
export class CredentialNotFoundError extends Error {
  constructor(ref: string) {
    super(ref);
    this.name = "CredentialNotFoundError";
  }
}
const STORE_VERSION = 1;
interface CredentialRoot {
  version: number;
  revision: number;
  credentials: Record<string, Record<string, unknown>>;
}
export class CredentialStore {
  readonly path: string;
  private secretStore: SecretStore;
  constructor(path: string, secretStore: SecretStore) {
    this.path = resolve(path);
    this.secretStore = secretStore;
  }
  private readRoot(): CredentialRoot {
    if (!existsSync(this.path)) {
      return { version: STORE_VERSION, revision: 0, credentials: {} };
    }
    let data: unknown;
    try {
      data = Bun.YAML.parse(readFileSync(this.path, "utf8")) as unknown;
    } catch (exc) {
      throw new Error(
        `Failed to parse credentials ${this.path}: ${String(exc)}`,
        {
          cause: exc,
        },
      );
    }
    if (data === null || data === undefined) {
      return { version: STORE_VERSION, revision: 0, credentials: {} };
    }
    if (!isRecord(data))
      throw new Error("Credential store root must be a mapping");
    if (data.version !== STORE_VERSION) {
      throw new Error(`Credential store version must be ${STORE_VERSION}`);
    }
    if (!isRecord(data.credentials)) {
      throw new Error("Credential store credentials must be a mapping");
    }
    return {
      version: STORE_VERSION,
      revision: typeof data.revision === "number" ? data.revision : 0,
      credentials: data.credentials as Record<string, Record<string, unknown>>,
    };
  }
  private writeRoot(root: CredentialRoot): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, Bun.YAML.stringify(root) as string, "utf8");
    renameSync(tmp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      void 0;
    }
  }
  private nextRevision(root: CredentialRoot): number {
    const maxExisting = Math.max(
      root.revision,
      ...Object.values(root.credentials)
        .filter(isRecord)
        .map((value) =>
          typeof value.revision === "number" ? value.revision : 0,
        ),
      0,
    );
    root.revision = maxExisting + 1;
    return root.revision;
  }
  private encryptSecrets(
    secrets: Record<string, string>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(secrets)) {
      out[key] = this.secretStore.isEncrypted(value)
        ? value
        : this.secretStore.encrypt(value);
    }
    return out;
  }
  private decryptSecrets(
    secrets: Record<string, unknown>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(secrets)) {
      out[key] =
        typeof value === "string"
          ? this.secretStore.decrypt(value)
          : String(value);
    }
    return out;
  }
  get(ref: string): CredentialRecord {
    if (ref.startsWith("env:")) {
      return {
        ref,
        kind: "env",
        public: {},
        secrets: { value: process.env[ref.slice(4)] ?? "" },
        meta: {},
      };
    }
    const root = this.readRoot();
    const value = root.credentials[ref];
    if (value === undefined) throw new CredentialNotFoundError(ref);
    if (!isRecord(value))
      throw new Error(`Credential entry must be a mapping: ${ref}`);
    const publicRaw = value.public ?? {};
    const secretsRaw = value.secrets ?? {};
    const metaRaw = value.meta ?? {};
    if (!isRecord(publicRaw) || !isRecord(secretsRaw) || !isRecord(metaRaw)) {
      throw new Error(`Credential entry maps invalid for ${ref}`);
    }
    return {
      ref,
      kind: String(value.kind ?? ""),
      public: { ...publicRaw },
      secrets: this.decryptSecrets(secretsRaw),
      meta: { ...metaRaw },
    };
  }
  getOptional(ref: string): CredentialRecord | null {
    if (!ref) return null;
    try {
      return this.get(ref);
    } catch (exc) {
      if (exc instanceof CredentialNotFoundError) return null;
      throw exc;
    }
  }
  getVersioned(ref: string): {
    record: CredentialRecord;
    revision: number | null;
  } {
    if (ref.startsWith("env:")) {
      return { record: this.get(ref), revision: 0 };
    }
    const root = this.readRoot();
    const record = this.get(ref);
    const entry = root.credentials[ref];
    const revision =
      entry && typeof entry.revision === "number" ? entry.revision : 0;
    return { record, revision };
  }
  put(record: CredentialRecord): void {
    if (record.ref.startsWith("env:")) {
      throw new Error("Cannot persist env: credential refs");
    }
    if (!record.ref) throw new Error("CredentialRecord.ref must be non-empty");
    if (!record.kind)
      throw new Error("CredentialRecord.kind must be non-empty");
    for (const [key, value] of Object.entries(record.secrets)) {
      if (!key || typeof value !== "string") {
        throw new Error("Credential secret keys and values must be strings");
      }
    }
    const root = this.readRoot();
    const credentials = { ...root.credentials };
    credentials[record.ref] = {
      revision: this.nextRevision(root),
      kind: record.kind,
      public: { ...record.public },
      secrets: this.encryptSecrets({ ...record.secrets }),
      meta: { ...record.meta },
    };
    root.credentials = credentials;
    this.writeRoot(root);
  }
  putIfAbsent(record: CredentialRecord): boolean {
    if (record.ref.startsWith("env:")) {
      throw new Error("Cannot persist env: credential refs");
    }
    if (!record.ref) throw new Error("CredentialRecord.ref must be non-empty");
    if (!record.kind)
      throw new Error("CredentialRecord.kind must be non-empty");
    const root = this.readRoot();
    if (record.ref in root.credentials) return false;
    const credentials = { ...root.credentials };
    credentials[record.ref] = {
      revision: this.nextRevision(root),
      kind: record.kind,
      public: { ...record.public },
      secrets: this.encryptSecrets({ ...record.secrets }),
      meta: { ...record.meta },
    };
    root.credentials = credentials;
    this.writeRoot(root);
    return true;
  }
  delete(ref: string): boolean {
    const root = this.readRoot();
    if (!(ref in root.credentials)) return false;
    const credentials = { ...root.credentials };
    delete credentials[ref];
    this.nextRevision(root);
    root.credentials = credentials;
    this.writeRoot(root);
    return true;
  }
  listRefs(): string[] {
    return Object.keys(this.readRoot().credentials).sort();
  }
  cleanupCandidates(opts: {
    owner: string;
    nowSeconds: number;
    referenced: Set<string>;
    discardedRefs?: Set<string>;
  }): void {
    for (const ref of this.listRefs()) {
      if (opts.referenced.has(ref)) continue;
      let record: CredentialRecord;
      try {
        record = this.get(ref);
      } catch {
        continue;
      }
      const discarded = opts.discardedRefs?.has(ref) ?? false;
      const expired =
        record.meta.candidate_owner === opts.owner &&
        Number(record.meta.candidate_expires_at ?? 0) <= opts.nowSeconds;
      if (discarded || expired) this.delete(ref);
    }
  }
}
