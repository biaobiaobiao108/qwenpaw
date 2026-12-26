// Catalog rows, chats.json bytes, and chat identities are captured
// before staging and re-checked after, so concurrent conversation
// changes fail the backup instead of producing a torn archive.
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { expandHome } from "../config/agent-config.ts";
import {
  defaultRootConfig,
  loadRootConfig,
  configPath,
} from "../config/root-config.ts";
import { computeSignature } from "./signing.ts";
import {
  archiveHistoryDbFilename,
  backupHistoryDatabase,
  configuredHistoryDbPath,
  historyAgentConfigBytes,
  validateHistoryDatabase,
} from "./history.ts";
import { stageWorkspaceFiles } from "./sqlite-snapshot.ts";
import { ZipWriter, readCentralDirectory, readEntryBytes } from "./zip.ts";
import { metaToJson, type BackupMeta } from "./models.ts";
export class BackupCancelled extends Error {
  constructor() {
    super("backup cancelled");
    this.name = "BackupCancelled";
  }
}
export interface AgentProfileRefLike {
  workspace_dir?: string;
  [key: string]: unknown;
}
export interface CreateBackupDeps {
  workingDir: string;
  backupDir: string;
  secretDir: string;
  skillPoolDir: string;
  version: string;
  profiles?: () => Promise<Record<string, AgentProfileRefLike>>;
}
export type BackupProgressEvent =
  | { type: "start"; total_agents: number; percent: number }
  | {
      type: "agent";
      agent_id: string;
      index: number;
      total: number;
      percent: number;
    }
  | { type: "saving"; percent: number };
const PREFIX_WORKSPACES = "data/workspaces/";
const PREFIX_SECRETS = "data/secrets/";
const PREFIX_SKILL_POOL = "data/skill_pool/";
const PREFIX_CONFIG = "data/config.json";
const META_FILE = "meta.json";
function collectFiles(root: string): string[] {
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
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}
interface SessionManifest {
  paths: Set<string>;
  catalogExists: boolean;
  rows: Array<[string, string, string, string]>;
  chatsBytes: Uint8Array | null;
  chatIdentities: Set<string>;
}
function sessionManifest(workspace: string): SessionManifest {
  const transcriptsDir = join(workspace, "transcripts");
  let staged: string[] = [];
  let paths = new Set<string>();
  if (existsSync(transcriptsDir)) {
    const names = readdirSync(transcriptsDir);
    staged = names.filter(
      (name) => name.startsWith(".deleting-") && name.endsWith(".db"),
    );
    paths = new Set(
      names
        .filter((name) => name.endsWith(".db"))
        .map((name) => join(transcriptsDir, name)),
    );
  }
  if (staged.length > 0) {
    throw new Error("conversation deletion cleanup is pending");
  }
  const catalogPath = join(workspace, "transcript_catalog.db");
  const catalogExists = existsSync(catalogPath);
  let rows: Array<[string, string, string, string]> = [];
  if (catalogExists) {
    const db = new Database(catalogPath, { readonly: true });
    try {
      const hasDeletion = db
        .query(
          "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'deletion_operations'",
        )
        .get();
      if (hasDeletion) {
        const pending = db
          .query("SELECT operation_id FROM deletion_operations LIMIT 1")
          .get();
        if (pending)
          throw new Error("conversation deletion cleanup is pending");
      }
      rows = (
        db
          .query(
            "SELECT storage_id, session_id, user_id, channel FROM transcript_files ORDER BY storage_id",
          )
          .all() as Array<Record<string, unknown>>
      ).map(
        (row) =>
          [
            String(row.storage_id),
            String(row.session_id),
            String(row.user_id),
            String(row.channel),
          ] as [string, string, string, string],
      );
    } finally {
      db.close();
    }
    const missing = rows.some(
      ([storageId]) => !paths.has(join(transcriptsDir, storageId + ".db")),
    );
    if (missing) throw new Error("conversation catalog references missing DB");
    const owned = new Set(rows.map(([storageId]) => storageId));
    for (const path of paths) {
      const stem = path.split("/").pop()!.replace(/\.db$/, "");
      if (!owned.has(stem)) throw new Error("unowned transcript database");
    }
  }
  const chatsPath = join(workspace, "chats.json");
  const chatsBytes = existsSync(chatsPath) ? readFileSync(chatsPath) : null;
  const chatIdentities = new Set<string>();
  if (chatsBytes !== null) {
    const byIdentity = new Map(
      rows.map((row) => [JSON.stringify(row.slice(1)), row[0]!]),
    );
    const doc = JSON.parse(chatsBytes.toString("utf8")) as {
      chats?: Array<Record<string, unknown>>;
    };
    for (const chat of doc.chats ?? []) {
      const identity: [string, string, string] = [
        String(chat.session_id ?? ""),
        String(chat.user_id ?? ""),
        String(chat.channel ?? "console"),
      ];
      const storageId = byIdentity.get(JSON.stringify(identity));
      if (storageId !== undefined && chat.storage_id !== storageId) {
        throw new Error("chat directory and catalog disagree");
      }
      chatIdentities.add(
        JSON.stringify([...identity, chat.storage_id ?? null]),
      );
    }
  }
  return { paths, catalogExists, rows, chatsBytes, chatIdentities };
}
function validateSessionSnapshots(
  workspace: string,
  snapshots: Map<string, string>,
  manifest: SessionManifest,
): void {
  const databases = [...manifest.paths].sort();
  const catalogPath = join(workspace, "transcript_catalog.db");
  if (manifest.catalogExists) databases.push(catalogPath);
  for (const database of databases) {
    const snapshot = snapshots.get(database);
    if (!snapshot) throw new Error("conversation database snapshot missing");
    const db = new Database(snapshot, { readonly: true });
    try {
      if (database === catalogPath) {
        const rows = (
          db
            .query(
              "SELECT storage_id, session_id, user_id, channel FROM transcript_files ORDER BY storage_id",
            )
            .all() as Array<Record<string, unknown>>
        ).map(
          (row) =>
            [
              String(row.storage_id),
              String(row.session_id),
              String(row.user_id),
              String(row.channel),
            ] as [string, string, string, string],
        );
        if (JSON.stringify(rows) !== JSON.stringify(manifest.rows)) {
          throw new Error("conversation catalog changed");
        }
      } else {
        const stem = database.split("/").pop()!.replace(/\.db$/, "");
        const expected = manifest.rows.find((row) => row[0] === stem);
        if (expected) {
          const actual = (
            db
              .query(
                "SELECT storage_id, session_id, user_id, channel FROM transcript_sessions",
              )
              .all() as Array<Record<string, unknown>>
          ).map((row) => [
            String(row.storage_id),
            String(row.session_id),
            String(row.user_id),
            String(row.channel),
          ]);
          if (JSON.stringify(actual) !== JSON.stringify([expected])) {
            throw new Error("conversation DB identity mismatch");
          }
        }
      }
    } finally {
      db.close();
    }
  }
}
async function addAgentWorkspaces(opts: {
  writer: ZipWriter;
  validAgents: Array<[string, AgentProfileRefLike]>;
  progressCallback?:
    ((current: number, total: number, agentId: string) => void) | null;
  isCancelled?: () => boolean;
}): Promise<boolean> {
  const total = opts.validAgents.length;
  console.log(
    `Backing up ${total} agent(s): ${opts.validAgents.map(([aid]) => aid).join(", ")}`,
  );
  for (let i = 0; i < opts.validAgents.length; i++) {
    if (opts.isCancelled?.()) return false;
    const [aid, ref] = opts.validAgents[i]!;
    opts.progressCallback?.(i, total, aid);
    const ws = resolve(expandHome(String(ref.workspace_dir ?? "")));
    let wsStat;
    try {
      wsStat = statSync(ws);
    } catch {
      wsStat = null;
    }
    if (!wsStat?.isDirectory()) {
      console.warn(`Agent '${aid}' workspace directory not found: ${ws}`);
      continue;
    }
    const manifest = sessionManifest(ws);
    let fileCount = 0;
    let skipped = 0;
    const snapshotDir = mkdtempSync(join(tmpdir(), `qwenpaw-history-${aid}-`));
    try {
      const entries = collectFiles(ws);
      const stagedResult = stageWorkspaceFiles({
        entries,
        stagingDir: snapshotDir,
        ...(opts.isCancelled ? { isCancelled: opts.isCancelled } : {}),
      });
      if (stagedResult === null) return false;
      const { snapshots, sidecars } = stagedResult;
      const configPath =
        snapshots.get(join(ws, "agent.json")) ?? join(snapshotDir, "absent");
      const historyDb = configuredHistoryDbPath(ws, { configPath });
      const historyFilename = archiveHistoryDbFilename(ws, historyDb);
      const relToWs = relative(ws, historyDb);
      const insideWs =
        relToWs !== "" && !relToWs.startsWith(".." + "/") && relToWs !== "..";
      if (insideWs) {
        const historySnapshot = snapshots.get(historyDb);
        if (historySnapshot) {
          validateHistoryDatabase(historySnapshot, { checkIntegrity: false });
        }
      } else if (existsSync(historyDb)) {
        const externalSnapshot = join(snapshotDir, "history.db");
        backupHistoryDatabase(historyDb, externalSnapshot);
        await opts.writer.addFile(
          externalSnapshot,
          `${PREFIX_WORKSPACES}${aid}/${historyFilename}`,
        );
        fileCount += 1;
      }
      validateSessionSnapshots(ws, snapshots, manifest);
      if (manifest.chatsBytes !== null) {
        await opts.writer.addBytes(
          `${PREFIX_WORKSPACES}${aid}/chats.json`,
          manifest.chatsBytes,
        );
        fileCount += 1;
      }
      for (const entry of entries) {
        if (opts.isCancelled?.()) return false;
        if (sidecars.has(entry) || entry === join(ws, "chats.json")) continue;
        const source = snapshots.get(entry);
        if (!source) {
          skipped += 1;
          console.warn(`Skipping inaccessible backup file: ${entry}`);
          continue;
        }
        const rel = entry
          .slice(ws.length + 1)
          .split("\\")
          .join("/");
        const arcname = `${PREFIX_WORKSPACES}${aid}/${rel}`;
        if (rel === "agent.json") {
          const stagedBytes = readFileSync(source);
          await opts.writer.addBytes(
            arcname,
            historyAgentConfigBytes(stagedBytes, historyFilename),
          );
        } else {
          await opts.writer.addFile(source, arcname);
        }
        fileCount += 1;
      }
      const current = sessionManifest(ws);
      if (
        JSON.stringify([...current.paths].sort()) !==
          JSON.stringify([...manifest.paths].sort()) ||
        current.catalogExists !== manifest.catalogExists ||
        JSON.stringify(current.rows) !== JSON.stringify(manifest.rows) ||
        [...current.chatIdentities].sort().join("\n") !==
          [...manifest.chatIdentities].sort().join("\n")
      ) {
        throw new Error("conversation metadata changed; retry backup");
      }
    } finally {
      rmSync(snapshotDir, { recursive: true, force: true });
    }
    if (skipped > 0) {
      console.warn(
        `Agent '${aid}': skipped ${skipped} file(s) that could not be added to the backup`,
      );
    }
    console.debug(`Agent '${aid}': ${fileCount} file(s) added from ${ws}`);
  }
  return !(opts.isCancelled?.() ?? false);
}
async function addTreeToZip(opts: {
  writer: ZipWriter;
  rootDir: string;
  prefix: string;
  isCancelled?: () => boolean;
}): Promise<boolean> {
  if (!existsSync(opts.rootDir)) {
    console.warn(`Directory not found: ${opts.rootDir}`);
    return true;
  }
  console.log(`Backing up ${opts.rootDir}`);
  let fileCount = 0;
  for (const entry of collectFiles(opts.rootDir)) {
    if (opts.isCancelled?.()) return false;
    const rel = entry
      .slice(opts.rootDir.length + 1)
      .split("\\")
      .join("/");
    await opts.writer.addFile(entry, `${opts.prefix}${rel}`);
    fileCount += 1;
  }
  console.log(`${opts.prefix} backed up: ${fileCount} file(s)`);
  return true;
}
export function getSystemInfo(): Record<string, unknown> {
  return {
    os: "Linux",
    os_version: "",
    os_release: "",
    machine: process.arch === "x64" ? "x86_64" : process.arch,
    runtime_version: `bun ${Bun.version}`,
    runtime_implementation: "Bun",
  };
}
export function generateBackupId(version: string): string {
  const ver = version.replace(/[^a-zA-Z0-9._-]/g, "_");
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const ts = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const short = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `qwenpaw-${ver}-${ts}-${short}`;
}
export async function createBackupArchive(opts: {
  deps: CreateBackupDeps;
  meta: BackupMeta;
  reqAgents: string[];
  onProgress: (event: BackupProgressEvent) => void;
  isCancelled: () => boolean;
}): Promise<BackupMeta> {
  const { deps, meta } = opts;
  mkdirSync(deps.backupDir, { recursive: true });
  const dest = join(deps.backupDir, `${meta.id}.zip`);
  const tmp = join(deps.backupDir, `${meta.id}.tmp`);
  if (opts.isCancelled()) throw new BackupCancelled();
  const signedTmp = tmp + ".signed";
  let signer: ZipWriter | undefined;
  const writer = new ZipWriter(tmp);
  let backedUp: string[] = [];
  try {
    const validAgents: Array<[string, AgentProfileRefLike]> = [];
    const missing: string[] = [];
    if (meta.scope.include_agents) {
      const profiles = deps.profiles
        ? await deps.profiles()
        : (await loadRootConfig(configPath(deps.workingDir))).agents.profiles;
      for (const aid of opts.reqAgents) {
        const ref = (profiles as Record<string, AgentProfileRefLike>)[aid];
        if (ref) validAgents.push([aid, ref]);
        else missing.push(aid);
      }
    }
    opts.onProgress({
      type: "start",
      total_agents: validAgents.length,
      percent: 0,
    });
    if (missing.length > 0) {
      console.warn(
        `Skipping agents not found in config: ${missing.join(", ")}`,
      );
    }
    const progressCallback = (
      current: number,
      total: number,
      agentId: string,
    ): void => {
      const percent = Math.trunc(10 + (75 * current) / Math.max(total, 1));
      opts.onProgress({
        type: "agent",
        agent_id: agentId,
        index: current,
        total,
        percent,
      });
    };
    let cancelled = false;
    if (validAgents.length > 0) {
      const ok = await addAgentWorkspaces({
        writer,
        validAgents,
        progressCallback,
        isCancelled: opts.isCancelled,
      });
      if (!ok) cancelled = true;
      else backedUp = validAgents.map(([aid]) => aid);
    }
    if (!cancelled && meta.scope.include_global_config) {
      const globalConfigPath = configPath(deps.workingDir);
      if (existsSync(globalConfigPath)) {
        await writer.addFile(globalConfigPath, PREFIX_CONFIG);
      } else {
        // Fresh installs that never ran `init` have no config.json on
        // disk (loadRootConfig falls back to defaults in memory).
        // Back up the effective defaults instead of failing the job.
        await writer.addBytes(
          PREFIX_CONFIG,
          Buffer.from(
            JSON.stringify(defaultRootConfig(deps.workingDir), null, 2),
            "utf8",
          ),
        );
      }
    }
    if (!cancelled && meta.scope.include_secrets) {
      const ok = await addTreeToZip({
        writer,
        rootDir: deps.secretDir,
        prefix: PREFIX_SECRETS,
        isCancelled: opts.isCancelled,
      });
      if (!ok) cancelled = true;
    }
    if (!cancelled && meta.scope.include_skill_pool) {
      const ok = await addTreeToZip({
        writer,
        rootDir: deps.skillPoolDir,
        prefix: PREFIX_SKILL_POOL,
        isCancelled: opts.isCancelled,
      });
      if (!ok) cancelled = true;
    }
    if (cancelled || opts.isCancelled()) throw new BackupCancelled();
    meta.agent_count = backedUp.length;
    meta.qwenpaw_version = deps.version;
    meta.system_info = getSystemInfo();
    meta.accepted_via_trust = false;
    opts.onProgress({ type: "saving", percent: 90 });
    if (opts.isCancelled()) throw new BackupCancelled();
    writer.close();
    meta.signature = await computeSignature(tmp, meta, deps.backupDir);

    const entries = await readCentralDirectory(tmp);
    signer = new ZipWriter(signedTmp);
    await signer.addBytes(META_FILE, Buffer.from(metaToJson(meta), "utf8"));
    for (const entry of entries) {
      if (opts.isCancelled()) throw new BackupCancelled();
      if (entry.isDir) {
        await signer.addDir(entry.name, {
          date: entry.date,
          externalAttr: entry.externalAttr,
        });
      } else {
        const data = await readEntryBytes(tmp, entry);
        await signer.addBytes(entry.name, data, {
          date: entry.date,
          externalAttr: entry.externalAttr,
        });
      }
    }
    signer.close();
    if (opts.isCancelled()) throw new BackupCancelled();
    renameSync(signedTmp, dest);
    return meta;
  } finally {
    for (const output of [writer, signer]) {
      try {
        output?.abort();
      } catch (error) {
        console.error("Failed to close backup file", error);
      }
    }
    for (const file of [tmp, signedTmp]) {
      try {
        rmSync(file, { force: true });
      } catch (error) {
        console.error("Failed to remove backup file", file, error);
      }
    }
  }
}
