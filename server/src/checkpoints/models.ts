// Port of checkpoints/models.py. CheckpointEntry mirrors the frozen
// dataclass field order because the graph route serializes it with
// asdict() and adds sha/session_title/chat_id on top.
export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointError";
  }
}
export interface CheckpointEntry {
  ref: string;
  kind: string;
  session_key: string;
  name: string;
  commit: string;
  timestamp_ms: number;
  subject: string;
  query: string | null;
  channel: string;
  restore_index: number | null;
  parent_commit: string | null;
  is_head: boolean;
  user_id: string;
  session_id: string;
}
export interface SnapshotResult {
  ref: string;
  commit: string;
  tree: string;
  parent_commit: string | null;
  timestamp_ms: number;
}
export interface RestorePlan {
  target: string;
  commit: string;
  conversation_path: string;
  restore_paths: string[];
  delete_paths: string[];
  file_paths: string[];
  include_memory: boolean;
  include_files: boolean;
}
export interface RestoreResult {
  target: string;
  commit: string;
  restored_paths: string[];
  pre_restore_ref: string | null;
  dry_run: boolean;
  include_memory: boolean;
  include_files: boolean;
  deleted_paths: string[];
  file_paths: string[];
}
export interface GcResult {
  deleted_refs: string[];
  kept_refs: string[];
  dry_run: boolean;
}
