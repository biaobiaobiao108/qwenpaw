// Port of checkpoints/tree_entries.py.
import { CheckpointError } from "./models.ts";
export const REGULAR_TREE_MODES: Record<string, number> = {
  "100644": 0o644,
  "100755": 0o755,
};
export const SYMLINK_TREE_MODE = "120000";
const RESTORABLE_MODES = new Set([
  ...Object.keys(REGULAR_TREE_MODES),
  SYMLINK_TREE_MODE,
]);
export interface TreeEntry {
  mode: string;
  object_id: string;
}
export function parseTreeEntries(
  output: string,
  opts: { commit: string; paths?: Set<string> | null },
): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const item of output.split("\u0000")) {
    if (!item) continue;
    const tab = item.indexOf("\t");
    const header = tab >= 0 ? item.slice(0, tab) : item;
    const path = tab >= 0 ? item.slice(tab + 1) : "";
    const fields = header.split(/\s+/).filter(Boolean);
    if (tab < 0 || !path || fields.length !== 3) {
      throw new CheckpointError(
        `Checkpoint contains malformed Git tree entry in ${opts.commit.slice(0, 12)}`,
      );
    }
    if (opts.paths && !opts.paths.has(path)) continue;
    const [mode, objectType, objectId] = fields as [string, string, string];
    if (objectType !== "blob" || !RESTORABLE_MODES.has(mode)) {
      throw new CheckpointError(
        `Checkpoint contains unsupported Git tree entry ${path}: mode=${mode}, type=${objectType}`,
      );
    }
    entries.set(path, { mode, object_id: objectId });
  }
  return entries;
}
