// Port of app/chats/context_revisions.py: content-addressed runtime
// revisions for one conversation database.
import type { Database } from "bun:sqlite";
import { readAgent, writeAgent } from "./agent-revisions.ts";
import {
  canonicalJson,
  digest,
  readObject,
  writeObject,
} from "./revision-objects.ts";

const CONTEXT_KEY = "agent.state.context";
const OBJECT_FETCH_CHUNK = 400;

export type RevisionKind =
  | "turn_commit"
  | "snapshot"
  | "usage_update"
  | "state_update"
  | "clear"
  | "restore"
  | "migration_anchor"
  | "migration_approximate";

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepCopy<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function splitState(state: JsonObj): [JsonObj, unknown[] | null] {
  const components = deepCopy(state) as JsonObj;
  const agent = components["agent"];
  if (!isObj(agent)) return [components, null];
  const agentState = agent["state"];
  if (!isObj(agentState)) return [components, null];
  const context = agentState["context"];
  if (!Array.isArray(context)) return [components, null];
  delete agentState["context"];
  return [components, context];
}

function writeContext(db: Database, context: unknown[]): string {
  let parentHash: string | null = null;
  context.forEach((item, idx) => {
    const length = idx + 1;
    const itemHash = writeObject(db, item, "context-item-v1");
    const nodePayload = canonicalJson({
      item: itemHash,
      length,
      parent: parentHash,
    });
    const nodeHash = digest(`context-node-v1\0${nodePayload}`);
    db.query(
      "INSERT OR IGNORE INTO context_nodes(" +
        "node_hash, parent_node_hash, item_hash, length) " +
        "VALUES (?, ?, ?, ?)",
    ).run(nodeHash, parentHash, itemHash, length);
    parentHash = nodeHash;
  });
  return writeObject(
    db,
    { head: parentHash, length: context.length },
    "context-ref-v1",
  );
}

function writeComponents(
  db: Database,
  args: {
    session_id: string;
    revision_id: string;
    state: JsonObj;
    parent_revision: string | null;
    previous_state: JsonObj | null;
  },
): void {
  const { session_id, revision_id, state, parent_revision, previous_state } =
    args;
  const [components, context] = splitState(state);
  const insert = db.query(
    "INSERT INTO revision_components VALUES (?, ?, ?, ?)",
  );
  if (Object.keys(state).length === 0) {
    const contentHash = writeObject(db, {}, "empty-state-v1");
    insert.run(session_id, revision_id, "", contentHash);
  }
  for (const key of Object.keys(components).sort()) {
    let contentHash: string;
    if (key === "agent") {
      const parentRow = parent_revision
        ? (db
            .query(
              "SELECT content_hash FROM revision_components " +
                "WHERE session_id = ? AND revision_id = ? " +
                "AND component_key = 'agent'",
            )
            .get(session_id, parent_revision) as {
            content_hash: string;
          } | null)
        : null;
      let previous: unknown;
      if (previous_state !== null) {
        previous = splitState(previous_state)[0]["agent"];
      } else if (parentRow) {
        previous = readAgent(db, parentRow.content_hash);
      } else {
        previous = null;
      }
      contentHash = writeAgent(db, components[key], {
        parent: parentRow ? parentRow.content_hash : null,
        previous,
      });
    } else {
      contentHash = writeObject(db, components[key]);
    }
    insert.run(session_id, revision_id, key, contentHash);
  }
  if (context !== null) {
    const contentHash = writeContext(db, context);
    insert.run(session_id, revision_id, CONTEXT_KEY, contentHash);
  }
}

export function recordRevision(
  db: Database,
  args: {
    session_id: string;
    turn_id: string | null;
    state: JsonObj;
    generation: number;
    usage_json: string | null;
    created_at: string;
    kind: RevisionKind;
    previous_state?: JsonObj | null;
  },
): string {
  const migrationAnchor =
    args.kind === "migration_anchor" || args.kind === "migration_approximate";
  if (args.turn_id !== null) {
    const turn = db
      .query(
        "SELECT status FROM transcript_turns " +
          "WHERE session_id = ? AND turn_id = ?",
      )
      .get(args.session_id, args.turn_id) as { status: string } | null;
    const terminal = new Set(["completed", "failed", "cancelled"]);
    if (
      turn === null ||
      (turn.status !== "running" &&
        !(migrationAnchor && terminal.has(turn.status)))
    ) {
      throw new Error(
        migrationAnchor
          ? "migration anchor requires a terminal turn"
          : "context revision requires a running turn",
      );
    }
  }
  const parent = db
    .query(
      "SELECT revision_id FROM current_context_revision " +
        "WHERE session_id = ?",
    )
    .get(args.session_id) as { revision_id: string } | null;
  const revisionId = crypto.randomUUID().replace(/-/g, "");
  db.query(
    "INSERT INTO context_revisions(" +
      "session_id, revision_id, parent_revision_id, anchor_turn_id, " +
      "kind, context_generation, current_usage_json, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    args.session_id,
    revisionId,
    parent ? parent.revision_id : null,
    args.turn_id,
    args.kind,
    args.generation,
    args.usage_json,
    args.created_at,
  );
  if (args.kind === "usage_update" && parent !== null) {
    db.query(
      "INSERT INTO revision_components " +
        "SELECT session_id, ?, component_key, content_hash " +
        "FROM revision_components " +
        "WHERE session_id = ? AND revision_id = ?",
    ).run(revisionId, args.session_id, parent.revision_id);
  } else {
    writeComponents(db, {
      session_id: args.session_id,
      revision_id: revisionId,
      state: args.state,
      parent_revision: parent ? parent.revision_id : null,
      previous_state: args.previous_state ?? null,
    });
  }
  db.query(
    "INSERT INTO current_context_revision VALUES (?, ?) " +
      "ON CONFLICT(session_id) DO UPDATE SET " +
      "revision_id = excluded.revision_id",
  ).run(args.session_id, revisionId);
  if (migrationAnchor && args.turn_id !== null) {
    db.query(
      "INSERT OR REPLACE INTO turn_context_revision VALUES (?, ?, ?)",
    ).run(args.session_id, args.turn_id, revisionId);
  }
  return revisionId;
}

export function commitTurnRevision(
  db: Database,
  args: { session_id: string; turn_id: string },
): void {
  db.query(
    "INSERT OR IGNORE INTO turn_context_revision " +
      "SELECT r.session_id, r.anchor_turn_id, r.revision_id " +
      "FROM context_revisions r " +
      "WHERE r.session_id = ? AND r.anchor_turn_id = ? " +
      "ORDER BY r.rowid DESC LIMIT 1",
  ).run(args.session_id, args.turn_id);
}

function readChain(db: Database, head: string, expected: number): string[] {
  const rows = db
    .query(
      "WITH RECURSIVE chain(step, parent_node_hash, item_hash) AS (" +
        "  SELECT 0, parent_node_hash, item_hash FROM context_nodes" +
        "  WHERE node_hash = ?" +
        "  UNION ALL" +
        "  SELECT chain.step + 1, node.parent_node_hash, node.item_hash" +
        "  FROM context_nodes AS node" +
        "  JOIN chain ON node.node_hash = chain.parent_node_hash" +
        "  WHERE chain.parent_node_hash IS NOT NULL AND chain.step < ?" +
        ") SELECT parent_node_hash, item_hash FROM chain ORDER BY step",
    )
    .all(head, expected + 1) as Array<{
    parent_node_hash: string | null;
    item_hash: string;
  }>;
  if (rows.length === 0) throw new Error("context node is missing");
  if (rows.length > expected) throw new Error("context chain length mismatch");
  if (rows[rows.length - 1]?.parent_node_hash !== null) {
    throw new Error(
      rows.length < expected
        ? "context node is missing"
        : "context chain length mismatch",
    );
  }
  return rows.map((r) => String(r.item_hash));
}

function readObjects(db: Database, hashes: string[]): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (let start = 0; start < hashes.length; start += OBJECT_FETCH_CHUNK) {
    const chunk = hashes.slice(start, start + OBJECT_FETCH_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .query(
        "SELECT content_hash, codec, payload FROM content_objects " +
          `WHERE content_hash IN (${placeholders})`,
      )
      .all(...chunk) as Array<{
      content_hash: string;
      payload: Uint8Array;
    }>;
    for (const row of rows) {
      found.set(
        String(row.content_hash),
        JSON.parse(new TextDecoder().decode(row.payload)) as unknown,
      );
    }
  }
  return found;
}

function readContext(db: Database, descriptor: JsonObj): unknown[] {
  const expected = Number(descriptor["length"] ?? 0);
  const nodeHash = descriptor["head"];
  const itemHashes =
    typeof nodeHash === "string" ? readChain(db, nodeHash, expected) : [];
  const payloads = readObjects(db, itemHashes);
  const items: unknown[] = [];
  for (const hash of itemHashes) {
    if (!payloads.has(hash)) throw new Error("revision object is missing");
    items.push(payloads.get(hash));
  }
  items.reverse();
  if (items.length !== expected)
    throw new Error("context chain length mismatch");
  return items;
}

export function revisionRetired(db: Database, revisionId: string): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM event_log WHERE idempotency_key = ? " +
          "AND event_type = 'migration.state_retired'",
      )
      .get(`migration:retired:${revisionId}`) !== null
  );
}

export function readRevisionState(
  db: Database,
  args: { session_id: string; revision_id: string },
): JsonObj {
  if (revisionRetired(db, args.revision_id))
    throw new Error("legacy revision state was retired");
  const rows = db
    .query(
      "SELECT component_key, content_hash FROM revision_components " +
        "WHERE session_id = ? AND revision_id = ? ORDER BY component_key",
    )
    .all(args.session_id, args.revision_id) as Array<{
    component_key: string;
    content_hash: string;
  }>;
  if (rows.length === 0) throw new Error("revision components are missing");
  const state: JsonObj = {};
  let context: unknown[] | null = null;
  for (const row of rows) {
    const key = String(row.component_key);
    const [codec, value] = readObject(db, String(row.content_hash));
    if (codec === "empty-state-v1") {
      if (key !== "" || canonicalJson(value) !== "{}" || rows.length !== 1)
        throw new Error("empty state descriptor is invalid");
      continue;
    }
    if (key === CONTEXT_KEY) {
      if (codec !== "context-ref-v1" || !isObj(value))
        throw new Error("context descriptor is invalid");
      context = readContext(db, value);
    } else if (key === "agent") {
      state[key] = readAgent(db, String(row.content_hash));
    } else {
      state[key] = value;
    }
  }
  if (context !== null) {
    if (!isObj(state["agent"])) state["agent"] = {};
    const agent = state["agent"] as JsonObj;
    if (!isObj(agent["state"])) agent["state"] = {};
    (agent["state"] as JsonObj)["context"] = context;
  }
  return state;
}

export function hasTurnRevision(
  db: Database,
  args: { session_id: string; turn_id: string },
): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM turn_context_revision AS t " +
          "JOIN context_revisions AS r ON r.session_id = t.session_id " +
          "AND r.revision_id = t.revision_id " +
          "WHERE t.session_id = ? AND t.turn_id = ? LIMIT 1",
      )
      .get(args.session_id, args.turn_id) !== null
  );
}
