import type { Database } from "bun:sqlite";
import { pythonUtcNow } from "../../../chats/event-store.ts";

function sourceSession(id: string): string {
  const separator = "\u001fcontext:";
  const marker = id.lastIndexOf(separator);
  return marker >= 0 && /^\d+$/.test(id.slice(marker + separator.length))
    ? id.slice(0, marker)
    : id;
}
export function transcriptTime(
  db: Database,
  session: string,
  id: string,
): string | null {
  const row = db
    .query(
      "SELECT created_at FROM transcript_messages WHERE session_id=? AND message_id=? AND role='user' AND julianday(created_at) IS NOT NULL",
    )
    .get(sourceSession(session), id) as { created_at: string } | null;
  return row?.created_at ?? null;
}

export const timeMigration = "scroll-user-transcript-time-v1";
export function repairTranscriptTimes(
  db: Database,
  record: (args: {
    sessionId: string;
    agentId: string | null;
    dedupKey: string;
    seq: number;
  }) => void,
) {
  const changes = db.query(
    "UPDATE conversation_history SET created_at=? WHERE seq=?",
  );
  const rows = db
    .query(
      `SELECT seq,session_id,agent_id,dedup_key,created_at FROM conversation_history
WHERE role='user' AND kind='context_msg' AND dedup_key IS NOT NULL
AND created_at GLOB '*000+00:00'`,
    )
    .all() as {
    seq: number;
    session_id: string;
    agent_id: string | null;
    dedup_key: string;
    created_at: string;
  }[];
  let count = 0;
  for (const row of rows) {
    const original = transcriptTime(db, row.session_id, row.dedup_key);
    if (!original || !(Date.parse(original) < Date.parse(row.created_at)))
      continue;
    changes.run(original, row.seq);
    record({
      seq: row.seq,
      sessionId: row.session_id,
      agentId: row.agent_id,
      dedupKey: row.dedup_key,
    });
    count++;
  }
  db.query("INSERT OR IGNORE INTO history_migrations VALUES ('',?,?)").run(
    timeMigration,
    pythonUtcNow(),
  );
  return count;
}
