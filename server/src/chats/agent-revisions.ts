// Port of app/chats/agent_revisions.py: immutable agent revisions
// with shared fields and replayable deltas.
import type { Database } from "bun:sqlite";
import { canonicalJson, readObject, writeObject } from "./revision-objects.ts";

export const AGENT_CODEC = "agent-delta-v1";
const MEMORY = [
  "state",
  "middle_context",
  "qwenpaw_auto_memory_turn_state",
] as const;
const PATHS: Record<string, readonly string[]> = {
  scroll: ["scroll"],
  seen: [...MEMORY, "seen"],
  turn_marker: [...MEMORY, "search", "turn_marker"],
  reply_id: ["state", "reply_context", "reply_id"],
};

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepCopy<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function partition(agent: unknown): [JsonObj, Record<string, JsonObj>] {
  const shared: unknown = deepCopy(agent);
  const fields: Record<string, JsonObj> = {};
  for (const [name, path] of Object.entries(PATHS)) {
    let node: unknown = shared;
    for (const key of path.slice(0, -1)) {
      node = isObj(node) ? (node as JsonObj)[key] : undefined;
    }
    const last = path[path.length - 1] as string;
    if (isObj(node) && last in node) {
      fields[name] = { value: (node as JsonObj)[last] };
      delete (node as JsonObj)[last];
    } else {
      fields[name] = {};
    }
  }
  return [isObj(shared) ? shared : {}, fields];
}

function isStringSet(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.every((x) => typeof x === "string") &&
    canonicalJson(v) === canonicalJson([...new Set(v)].sort())
  );
}

type PatchOp = [string, (string | number)[], ...unknown[]];

function diff(before: unknown, after: unknown, path: string[] = []): PatchOp[] {
  if (canonicalJson(before) === canonicalJson(after)) return [];
  if (isObj(before) && isObj(after)) {
    const result: PatchOp[] = [];
    for (const key of Object.keys(before)
      .filter((k) => !(k in after))
      .sort())
      result.push(["delete", [...path, key]]);
    for (const key of Object.keys(after).sort()) {
      if (!(key in before)) result.push(["set", [...path, key], after[key]]);
      else result.push(...diff(before[key], after[key], [...path, key]));
    }
    return result;
  }
  if (isStringSet(before) && isStringSet(after)) {
    return [
      [
        "members",
        [...path],
        [...new Set(after.filter((x) => !before.includes(x)))].sort(),
        [...new Set(before.filter((x) => !after.includes(x)))].sort(),
      ],
    ];
  }
  return [["set", [...path], deepCopy(after)]];
}

function applyPatch(value: unknown, operations: PatchOp[]): unknown {
  let current = value;
  for (const operation of operations) {
    const [kind, path, ...args] = operation;
    if (path.length === 0) {
      if (kind !== "set" || args.length !== 1)
        throw new Error("invalid agent root patch");
      current = deepCopy(args[0]);
      continue;
    }
    let node: unknown = current;
    for (const key of path.slice(0, -1)) node = (node as JsonObj)[key];
    const key = path[path.length - 1] as string;
    const target = node as JsonObj;
    if (kind === "delete" && args.length === 0) {
      delete target[key];
    } else if (kind === "set" && args.length === 1) {
      target[key] = deepCopy(args[0]);
    } else if (kind === "members" && args.length === 2) {
      const existing = target[key] as string[];
      const add = args[0] as string[];
      const remove = args[1] as string[];
      target[key] = [...new Set([...existing, ...add])]
        .filter((x) => !remove.includes(x))
        .sort();
    } else {
      throw new Error("invalid agent patch operation");
    }
  }
  return current;
}

function readChecked(
  db: Database,
  contentHash: string,
  codecs: readonly string[],
): [string, unknown] {
  const [actual, value] = readObject(db, contentHash, true);
  if (!codecs.includes(actual)) throw new Error("invalid agent object codec");
  return [actual, value];
}

export function writeAgent(
  db: Database,
  agentInput: unknown,
  opts: { parent?: string | null; previous?: unknown } = {},
): string {
  const parent = opts.parent ?? null;
  let previous: unknown = opts.previous ?? null;
  const agent = JSON.parse(canonicalJson(agentInput)) as unknown;
  if (parent !== null) {
    const [codec, value] = readChecked(db, parent, ["json-v1", AGENT_CODEC]);
    if (codec === "json-v1") {
      if (canonicalJson(previous) !== canonicalJson(value))
        throw new Error("agent parent does not match previous runtime");
      previous = value;
    }
    if (canonicalJson(agent) === canonicalJson(previous)) return parent;
  }
  const [shared, fields] = partition(agent);
  const [, old] = partition(parent !== null ? previous : null);
  const descriptor: JsonObj = {
    parent,
    shared: writeObject(db, shared, "agent-shared-v1"),
    pointers: {
      turn_marker: fields["turn_marker"],
      reply_id: fields["reply_id"],
    },
  };
  for (const key of ["scroll", "seen"] as const) {
    descriptor[key] = writeObject(
      db,
      diff(old[key], fields[key]),
      "agent-patch-v1",
    );
  }
  return writeObject(db, descriptor, AGENT_CODEC);
}

export function readAgent(db: Database, contentHash: string): JsonObj {
  const chain: JsonObj[] = [];
  const visited = new Set<string>();
  let fields: Record<string, JsonObj> = { scroll: {}, seen: {} };
  let current: string | null = contentHash;
  while (current !== null) {
    if (visited.has(current)) throw new Error("agent revision cycle");
    visited.add(current);
    const [codec, value] = readChecked(db, current, ["json-v1", AGENT_CODEC]);
    if (codec === "json-v1") {
      if (chain.length === 0) return value as JsonObj;
      const [, base] = partition(value);
      fields = {
        scroll: base["scroll"] as JsonObj,
        seen: base["seen"] as JsonObj,
      };
      break;
    }
    const descriptor = value as JsonObj;
    chain.push(descriptor);
    current = (descriptor["parent"] as string | null) ?? null;
  }
  if (chain.length === 0) throw new Error("agent revision is missing");
  for (const descriptor of [...chain].reverse()) {
    for (const key of ["scroll", "seen"] as const) {
      const operations = readChecked(db, descriptor[key] as string, [
        "agent-patch-v1",
      ])[1] as PatchOp[];
      fields[key] = applyPatch(fields[key], operations) as JsonObj;
    }
  }
  const target = chain[0] as JsonObj;
  const shared = readChecked(db, target["shared"] as string, [
    "agent-shared-v1",
  ])[1] as JsonObj;
  const pointers = target["pointers"] as Record<string, JsonObj>;
  Object.assign(fields, pointers);
  for (const [name, field] of Object.entries(fields)) {
    if (!("value" in field)) continue;
    let node: unknown = shared;
    const path = PATHS[name] as readonly string[];
    for (const key of path.slice(0, -1)) node = (node as JsonObj)[key];
    (node as JsonObj)[path[path.length - 1] as string] = field["value"];
  }
  return shared;
}

export function agentDependencies(
  db: Database,
  roots: Iterable<string>,
): Set<string> {
  const pending = [...roots];
  const found = new Set<string>();
  while (pending.length > 0) {
    const contentHash = pending.pop() as string;
    if (found.has(contentHash)) continue;
    found.add(contentHash);
    const [codec] = readObject(db, contentHash);
    if (codec !== AGENT_CODEC) continue;
    const descriptor = readChecked(db, contentHash, [
      AGENT_CODEC,
    ])[1] as JsonObj;
    for (const key of ["shared", "scroll", "seen"])
      pending.push(descriptor[key] as string);
    if (descriptor["parent"] !== null && descriptor["parent"] !== undefined)
      pending.push(descriptor["parent"] as string);
  }
  return found;
}
