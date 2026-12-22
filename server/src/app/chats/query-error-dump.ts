// Port of app/chats/query_error_dump.py: bounded diagnostic records
// for failed queries, written atomically and pruned by count/size.
import {
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DUMP_PREFIX = "qwenpaw_query_error_";
const DUMP_SUFFIX = ".json";
const MAX_FILES = 1000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const FIELD_BYTES = 256;
const MESSAGE_BYTES = 2 * 1024;
const TRACE_TAIL_BYTES = 24 * 1024;
const REQUEST_MAX_BYTES = 16 * 1024;
const TEMP_SUFFIX = ".json.tmp";
const DIR_ENV = "QWENPAW_QUERY_ERROR_DUMP_DIR";
const DEFAULT_CHANNEL = "console";
const REQUEST_EXCLUDED = new Set(["input"]);

type JsonRecord = Record<string, unknown>;

function dumpDirectory(): string {
  const configured = (process.env[DIR_ENV] ?? "").trim();
  if (!configured) return tmpdir();
  const directory = join(configured);
  try {
    mkdirSync(directory, { recursive: true });
  } catch (exc) {
    console.warn(
      `Cannot create ${DIR_ENV}=${JSON.stringify(configured)} (${exc instanceof Error ? exc.message : String(exc)}); falling back to ${tmpdir()}`,
    );
    return tmpdir();
  }
  return directory;
}

function safeJsonSerialize(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(safeJsonSerialize);
  if (typeof value === "object") {
    const out: JsonRecord = {};
    for (const [k, v] of Object.entries(value as JsonRecord)) {
      out[String(k)] = safeJsonSerialize(v);
    }
    return out;
  }
  return String(value);
}

function clipBytes(
  value: unknown,
  limit: number,
  tail = false,
): [string | null, boolean] {
  if (value === null || value === undefined) return [null, false];
  const text = typeof value === "string" ? value : String(value);
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return [text, false];
  const sliced = tail
    ? buf.subarray(buf.length - limit)
    : buf.subarray(0, limit);
  return [sliced.toString("utf8"), true];
}

function requestToDict(request: unknown): unknown {
  if (request === null || request === undefined) return null;
  try {
    let raw: unknown = request;
    const rec =
      typeof raw === "object" && raw !== null ? { ...(raw as JsonRecord) } : {};
    for (const key of REQUEST_EXCLUDED) delete rec[key];
    raw = rec;
    return safeJsonSerialize(raw);
  } catch (err) {
    return {
      _serialize_error:
        err instanceof Error ? err.constructor.name : typeof err,
    };
  }
}

function boundedRequest(request: unknown): [unknown, boolean] {
  const params = requestToDict(request);
  if (params === null) return [null, false];
  const size = Buffer.byteLength(JSON.stringify(params) ?? "", "utf8");
  if (size <= REQUEST_MAX_BYTES) return [params, false];
  return [
    {
      _omitted: "request parameters exceeded the size limit",
      _bytes: size,
    },
    true,
  ];
}

interface DumpEntry {
  path: string;
  mtimeMs: number;
  size: number;
}

function collectDumps(directory: string): DumpEntry[] | null {
  const entries: DumpEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (exc) {
    console.warn(
      `Cannot scan query error dump dir ${directory}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return null;
  }
  for (const name of names) {
    if (!name.startsWith(DUMP_PREFIX) || !name.endsWith(DUMP_SUFFIX)) continue;
    const path = join(directory, name);
    try {
      const info = statSync(path);
      if (!info.isFile()) continue;
      entries.push({ path, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      continue;
    }
  }
  return entries;
}

function pruneDumps(directory: string, keepPath?: string): void {
  const entries = collectDumps(directory);
  if (entries === null) return;
  entries.sort((a, b) => {
    const ka = a.path === keepPath ? 1 : 0;
    const kb = b.path === keepPath ? 1 : 0;
    if (ka !== kb) return kb - ka;
    return b.mtimeMs - a.mtimeMs;
  });
  let kept = 0;
  let total = 0;
  let pruned = 0;
  for (const entry of entries) {
    if (
      entry.path !== keepPath &&
      (kept >= MAX_FILES || total + entry.size > MAX_TOTAL_BYTES)
    ) {
      try {
        unlinkSync(entry.path);
        pruned += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(
            `Cannot remove query error dump ${entry.path}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      continue;
    }
    kept += 1;
    total += entry.size;
  }
  if (pruned > 1) {
    console.info(`Pruned ${pruned} query error dump(s) from ${directory}`);
  } else if (pruned) {
    console.debug(`Pruned an old query error dump from ${directory}`);
  }
}

function buildPayload(
  request: unknown,
  err: unknown,
  modelName: unknown,
): JsonRecord {
  let truncated = false;
  const clip = (value: unknown, limit: number, tail = false): string | null => {
    const [text, cut] = clipBytes(value, limit, tail);
    truncated = truncated || cut;
    return text;
  };
  const rec =
    typeof request === "object" && request !== null
      ? (request as JsonRecord)
      : null;
  const requestInfo: JsonRecord = {};
  if (rec) {
    requestInfo["session_id"] = clip(rec["session_id"], FIELD_BYTES);
    requestInfo["user_id"] = clip(rec["user_id"], FIELD_BYTES);
    requestInfo["channel"] = clip(
      rec["channel"] ?? DEFAULT_CHANNEL,
      FIELD_BYTES,
    );
  }
  const [params, paramsOmitted] = boundedRequest(request);
  const trace =
    err instanceof Error
      ? `${err.constructor.name}: ${err.message}\n${err.stack ?? ""}`
      : String(err ?? "");
  const payload: JsonRecord = {
    trace: clip(trace, TRACE_TAIL_BYTES, true),
    exception_type: clip(
      err instanceof Error ? err.constructor.name : typeof err,
      FIELD_BYTES,
    ),
    exception_message: clip(
      err instanceof Error ? err.message : String(err ?? ""),
      MESSAGE_BYTES,
    ),
    model_name: clip(modelName, FIELD_BYTES),
    request_info: requestInfo,
    request: params,
    ts_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  if (truncated || paramsOmitted) payload["truncated"] = true;
  return payload;
}

function writePayload(directory: string, payload: JsonRecord): string {
  const unique = crypto.randomUUID().replace(/-/g, "");
  const tempPath = join(directory, `${DUMP_PREFIX}${unique}${TEMP_SUFFIX}`);
  const finalPath = join(directory, `${DUMP_PREFIX}${unique}${DUMP_SUFFIX}`);
  try {
    writeFileSync(tempPath, JSON.stringify(payload, null, 2), "utf8");
    renameSync(tempPath, finalPath);
    return finalPath;
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // best effort
    }
    throw err;
  }
}

export function writeQueryErrorDump(
  request: unknown,
  err: unknown,
  modelName?: string | null,
): string | null {
  try {
    const directory = dumpDirectory();
    const payload = buildPayload(request, err, modelName);
    const path = writePayload(directory, payload);
    try {
      pruneDumps(directory, path);
    } catch (exc) {
      console.warn(
        `Failed to prune query error dumps in ${directory}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    return path;
  } catch (dumpErr) {
    console.warn(
      `Failed to write query error dump: ${dumpErr instanceof Error ? dumpErr.message : String(dumpErr)}`,
    );
    return null;
  }
}
