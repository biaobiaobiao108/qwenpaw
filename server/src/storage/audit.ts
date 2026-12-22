import { Database } from "bun:sqlite";

// Port of governance/audit.py schema and append semantics.

export interface AuditEvent {
  ts: number;
  workspace_dir: string;
  agent_id: string;
  session_id: string;
  tool_name: string;
  target: string;
  decision: string;
  reason?: string;
  extra?: Record<string, unknown>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_events (
    ts            INTEGER NOT NULL,
    workspace_dir TEXT NOT NULL,
    agent_id      TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    tool_name     TEXT NOT NULL,
    target        TEXT NOT NULL,
    decision      TEXT NOT NULL,
    reason        TEXT NOT NULL DEFAULT '',
    extra         TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);
CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_events(workspace_dir);
CREATE INDEX IF NOT EXISTS idx_audit_agent ON audit_events(agent_id);
CREATE INDEX IF NOT EXISTS idx_audit_tool ON audit_events(tool_name);
`;

export class AuditStore {
  private path: string;
  constructor(path: string) {
    this.path = path;
  }

  private connect(): Database {
    const db = new Database(this.path);
    db.exec(SCHEMA);
    return db;
  }

  append(event: AuditEvent): void {
    const db = this.connect();
    try {
      db.query(
        "INSERT INTO audit_events(ts, workspace_dir, agent_id, session_id, tool_name, target, decision, reason, extra) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        event.ts,
        event.workspace_dir,
        event.agent_id,
        event.session_id,
        event.tool_name,
        event.target,
        event.decision,
        event.reason ?? "",
        JSON.stringify(event.extra ?? {}),
      );
    } finally {
      db.close();
    }
  }

  query(filter: {
    workspace_dir?: string;
    agent_id?: string;
    tool_name?: string;
    sinceMs?: number;
    limit?: number;
  }): AuditEvent[] {
    const db = this.connect();
    try {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (filter.workspace_dir) {
        where.push("workspace_dir = ?");
        args.push(filter.workspace_dir);
      }
      if (filter.agent_id) {
        where.push("agent_id = ?");
        args.push(filter.agent_id);
      }
      if (filter.tool_name) {
        where.push("tool_name = ?");
        args.push(filter.tool_name);
      }
      if (filter.sinceMs !== undefined) {
        where.push("ts >= ?");
        args.push(filter.sinceMs);
      }
      const limit = filter.limit ?? 100;
      const sql = `SELECT ts, workspace_dir, agent_id, session_id, tool_name, target, decision, reason, extra FROM audit_events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC LIMIT ?`;
      const rows = db.query(sql).all(...args, limit) as Array<
        Record<string, unknown>
      >;
      return rows.map((r) => ({
        ts: Number(r.ts),
        workspace_dir: String(r.workspace_dir),
        agent_id: String(r.agent_id),
        session_id: String(r.session_id),
        tool_name: String(r.tool_name),
        target: String(r.target),
        decision: String(r.decision),
        reason: String(r.reason ?? ""),
        extra: JSON.parse(String(r.extra ?? "{}")) as Record<string, unknown>,
      }));
    } finally {
      db.close();
    }
  }
}
