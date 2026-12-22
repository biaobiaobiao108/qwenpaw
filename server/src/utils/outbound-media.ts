// Port of utils/outbound_media.py: host-owned snapshots created only by
// already-authorized media tools. The sync core runs without awaits, so
// no path lock is needed (Python's sync lock guards thread interleaving
// inside run_sync_io; the JS event loop cannot interleave mid-core).
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { writeTextAtomicSync, withPathLock } from "../agents/tools/file-io.ts";
import { localMediaPath } from "./media-paths.ts";

export const OUTBOUND_MEDIA_TTL_SECONDS = 7 * 86400;
export const OUTBOUND_MEDIA_MAX_BYTES = 512 * 1024 * 1024;
export const OUTBOUND_MEDIA_MAX_FILES = 256;

const STATE_SCHEMA = "qwenpaw.outbound-media.v1";
const HEX32 = /^[0-9a-f]{32}$/;

export interface OutboundMediaState {
  schema: string;
  name: string;
  expires_at: number;
  pending: string[];
  [k: string]: unknown;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function outboundRoot(workspace: string, create = false): string {
  const ws = resolve(workspace);
  if (create) mkdirSync(ws, { recursive: true });
  const root = join(ws, "media", "outbound");
  for (const directory of [dirname(root), root]) {
    if (isSymlink(directory)) {
      throw new ValueError("Outbound media directory must not be a symlink");
    }
    if (create) mkdirSync(directory, { recursive: true });
  }
  return root;
}

class ValueError extends Error {
  override name = "ValueError";
}

export function readOutboundState(directory: string): OutboundMediaState {
  const statePath = join(directory, ".state.json");
  if (
    !HEX32.test(basename(directory)) ||
    isSymlink(directory) ||
    isSymlink(statePath)
  ) {
    throw new ValueError("Invalid outbound media state");
  }
  const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<
    string,
    unknown
  >;
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    throw new ValueError("Invalid outbound media schema");
  }
  if (state.schema !== STATE_SCHEMA) {
    throw new ValueError("Invalid outbound media schema");
  }
  const name = state.name;
  if (
    typeof name !== "string" ||
    name === "" ||
    name === "." ||
    name === ".." ||
    basename(name) !== name
  ) {
    throw new ValueError("Invalid outbound media filename");
  }
  if (
    !Array.isArray(state.pending) ||
    !state.pending.every((pin) => typeof pin === "string")
  ) {
    throw new ValueError("Invalid outbound media pins");
  }
  if (
    typeof state.expires_at !== "number" ||
    !Number.isFinite(state.expires_at)
  ) {
    throw new ValueError("Invalid outbound media expiry");
  }
  return state as OutboundMediaState;
}

function removeOutboundDir(directory: string, name: string): void {
  if (isSymlink(directory) || isSymlink(join(directory, "data"))) {
    throw new ValueError("Invalid outbound media directory");
  }
  for (const path of [
    join(directory, "data", name),
    join(directory, ".part"),
    join(directory, ".state.json"),
  ]) {
    try {
      unlinkSync(path);
    } catch {
      // missing_ok
    }
  }
  if (exists(join(directory, "data"))) rmdirSync(join(directory, "data"));
  rmdirSync(directory);
}

function chargeCorruptDir(directory: string): number {
  let total = 0;
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(dir, name);
      if (isSymlink(path)) continue;
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path);
      else total += st.size;
    }
  };
  walk(directory);
  return total;
}

export function cleanupOutboundRoot(root: string): [number, number] {
  let total = 0;
  let count = 0;
  if (!exists(root)) return [total, count];
  for (const entry of readdirSync(root)) {
    const directory = join(root, entry);
    let isDir: boolean;
    try {
      isDir = statSync(directory).isDirectory();
    } catch {
      isDir = false;
    }
    if (isSymlink(directory) || !isDir || !HEX32.test(entry)) continue;
    try {
      const state = readOutboundState(directory);
      if (isSymlink(join(directory, "data"))) {
        throw new ValueError("Invalid outbound media directory");
      }
      const path = join(directory, "data", state.name);
      const info = lstatSync(path);
      if (!info.isFile()) continue;
      if (state.pending.length === 0 && state.expires_at <= Date.now() / 1000) {
        removeOutboundDir(directory, state.name);
        continue;
      }
      total += info.size;
      count += 1;
    } catch {
      total += chargeCorruptDir(directory);
      count += 1;
    }
  }
  return [total, count];
}

function writeStateJson(directory: string, state: OutboundMediaState): void {
  writeTextAtomicSync(
    join(directory, ".state.json"),
    JSON.stringify(state, null, 2),
    "utf-8",
    0o600,
  );
}

export function stageOutboundFileSync(
  sourcePath: string,
  workspaceDir: string,
): string {
  const name = basename(sourcePath);
  const resolved = realpathSync(sourcePath);
  const before = lstatSync(resolved);
  if (!before.isFile()) {
    throw new ValueError("Outbound media source must be a regular file");
  }
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(resolved, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) {
      throw new ValueError("Outbound media source must be a regular file");
    }
    const workspaceResolved = resolve(workspaceDir);
    if (
      resolved === workspaceResolved ||
      resolved.startsWith(`${workspaceResolved}/`)
    ) {
      return resolved;
    }
    const root = outboundRoot(workspaceDir, true);
    const [total, count] = cleanupOutboundRoot(root);
    if (
      count >= OUTBOUND_MEDIA_MAX_FILES ||
      total + info.size > OUTBOUND_MEDIA_MAX_BYTES
    ) {
      throw new ValueError("Outbound media storage quota exceeded");
    }
    const directory = join(root, randomUUID().replace(/-/g, ""));
    mkdirSync(directory, { mode: 0o700 });
    const destination = join(directory, "data", name);
    try {
      mkdirSync(join(directory, "data"), { mode: 0o700 });
      const partPath = join(directory, ".part");
      const outFd = openSync(partPath, "wx", 0o600);
      let size = 0;
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        for (;;) {
          const read = readChunk(fd, buffer);
          if (read === 0) break;
          size += read;
          if (total + size > OUTBOUND_MEDIA_MAX_BYTES) {
            throw new ValueError("Outbound media storage quota exceeded");
          }
          writeSync(outFd, buffer.subarray(0, read));
        }
      } finally {
        closeSync(outFd);
      }
      renameSync(partPath, destination);
      writeStateJson(directory, {
        schema: STATE_SCHEMA,
        name,
        expires_at: Date.now() / 1000 + OUTBOUND_MEDIA_TTL_SECONDS,
        pending: [],
      });
      return destination;
    } catch (err) {
      try {
        removeOutboundDir(directory, name);
      } catch {
        // Best-effort cleanup; the original error wins.
      }
      throw err;
    }
  } finally {
    closeSync(fd);
  }
}

function readChunk(fd: number, buffer: Buffer): number {
  return readSync(fd, buffer, 0, buffer.length, null);
}

export async function stageOutboundFile(
  path: string,
  workspaceDir: string,
): Promise<string> {
  return withPathLock(join(resolve(workspaceDir), "media", "outbound"), () =>
    stageOutboundFileSync(path, workspaceDir),
  );
}

export type ContentPart = Record<string, unknown>;

function locatorForPart(part: ContentPart): unknown {
  const kind = part.type;
  return kind === "audio" ? part.data : part[`${String(kind)}_url`];
}

function updateOutboundSync(
  workspaceDir: string,
  parts: ContentPart[],
  deliveryId: string,
  pending: boolean,
): void {
  const root = outboundRoot(workspaceDir);
  for (const part of parts) {
    const locator = locatorForPart(part);
    if (typeof locator !== "string") continue;
    const local = localMediaPath(locator);
    if (!local) continue;
    const path = resolve(local);
    const directory = dirname(dirname(path));
    if (
      dirname(directory) !== root ||
      basename(dirname(path)) !== "data" ||
      isSymlink(path)
    ) {
      continue;
    }
    if (isSymlink(dirname(path))) {
      throw new ValueError("Invalid outbound media directory");
    }
    let state: OutboundMediaState;
    try {
      state = readOutboundState(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (basename(path) !== state.name) continue;
    const pins = new Set(state.pending);
    if (pending) {
      pins.add(deliveryId);
    } else {
      pins.delete(deliveryId);
      state.expires_at = Date.now() / 1000 + OUTBOUND_MEDIA_TTL_SECONDS;
    }
    state.pending = [...pins].sort();
    writeStateJson(directory, state);
  }
}

export async function updateOutboundMedia(
  workspaceDir: string | null,
  contentParts: ContentPart[],
  deliveryId: string,
  opts: { pending: boolean },
): Promise<void> {
  if (workspaceDir !== null) {
    const root = join(resolve(workspaceDir), "media", "outbound");
    const candidates: ContentPart[] = [];
    const stack: ContentPart[] = [...contentParts];
    while (stack.length > 0) {
      const part = stack.pop() as ContentPart;
      if (part.type === "tool_result" && Array.isArray(part.output)) {
        for (const item of part.output as ContentPart[]) stack.push(item);
      }
      const locator = locatorForPart(part);
      if (typeof locator !== "string") continue;
      const local = localMediaPath(locator);
      if (!local) continue;
      const path = resolve(local);
      if (
        basename(dirname(path)) === "data" &&
        dirname(dirname(dirname(path))) === root &&
        HEX32.test(basename(dirname(dirname(path))))
      ) {
        candidates.push(part);
      }
    }
    if (candidates.length === 0) return;
    try {
      updateOutboundSync(workspaceDir, candidates, deliveryId, opts.pending);
    } catch (err) {
      if (opts.pending) throw err;
      console.warn(
        "Could not release outbound media delivery pin:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

export async function cleanupOutboundMedia(
  workspaceDir: string,
): Promise<void> {
  const root = outboundRoot(workspaceDir);
  cleanupOutboundRoot(root);
}
