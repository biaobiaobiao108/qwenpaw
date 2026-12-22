// Port of imap_ops.py: shared, data-safe IMAP mutation primitives.
// The source is never marked \Deleted until MOVE, COPY, or APPEND has
// proved that a target copy exists. Cleanup is UID-scoped only; global
// EXPUNGE is never used.
import { CapabilityError, MailError } from "./errors.ts";
import {
  quoteImap,
  type CommandResult,
  type ImapConnection,
} from "./imap-connection.ts";
import type { ProviderCapabilities } from "./providers.ts";
import { encodeFolder } from "./utf7.ts";

export interface UidExpungeResult {
  attempted: boolean;
  expunged: boolean;
  detail: string;
}

export type SelectFolder = (
  conn: ImapConnection,
  folder: string,
) => Promise<CommandResult>;

export function responseDetail(result: CommandResult): string {
  return result.text.trim();
}

export function checkResponse(result: CommandResult, action: string): void {
  if (result.typ.toUpperCase() !== "OK") {
    throw new MailError(
      `IMAP ${action} failed: ${result.typ} ${responseDetail(result)}`.trim(),
    );
  }
}

export async function ensureFolder(
  conn: ImapConnection,
  folder: string,
): Promise<{ folder: string; created: boolean; alreadyExists: boolean }> {
  if (!folder.trim()) {
    throw new MailError("Target folder must not be empty.");
  }
  const target = encodeFolder(folder);
  let result: CommandResult;
  try {
    result = await conn.create(target);
  } catch (exc) {
    if (exc instanceof MailError && /closed|timed out/i.test(exc.message)) {
      throw exc;
    }
    result = {
      typ: "NO",
      text: exc instanceof Error ? exc.message : String(exc),
      untagged: [],
      searchUids: [],
      fetchItems: [],
      exists: null,
      uidvalidity: null,
    };
  }
  if (result.typ.toUpperCase() === "OK") {
    return { folder, created: true, alreadyExists: false };
  }
  const detail = responseDetail(result);
  if (detail.toLowerCase().includes("exist")) {
    return { folder, created: false, alreadyExists: true };
  }
  let statusTyp: string;
  try {
    statusTyp = (await conn.status(target)).typ;
  } catch {
    statusTyp = "NO";
  }
  if (statusTyp.toUpperCase() === "OK") {
    return { folder, created: false, alreadyExists: true };
  }
  checkResponse(result, `CREATE '${folder}'`);
  throw new Error("unreachable");
}

export async function uidExpunge(
  conn: ImapConnection,
  uid: string,
  supported: boolean,
): Promise<UidExpungeResult> {
  if (!supported) {
    return { attempted: false, expunged: false, detail: "" };
  }
  try {
    const result = await conn.uid("EXPUNGE", uid);
    return {
      attempted: true,
      expunged: result.typ.toUpperCase() === "OK",
      detail: result.typ.toUpperCase() === "OK" ? "" : responseDetail(result),
    };
  } catch (exc) {
    if (exc instanceof MailError && /closed|timed out/i.test(exc.message)) {
      throw exc;
    }
    return {
      attempted: true,
      expunged: false,
      detail: exc instanceof Error ? exc.message : String(exc),
    };
  }
}

async function tryUid(
  conn: ImapConnection,
  command: string,
  ...args: string[]
): Promise<CommandResult> {
  try {
    return await conn.uid(command, ...args);
  } catch (exc) {
    if (exc instanceof MailError && /closed|timed out/i.test(exc.message)) {
      throw exc;
    }
    return {
      typ: "NO",
      text: exc instanceof Error ? exc.message : String(exc),
      untagged: [],
      searchUids: [],
      fetchItems: [],
      exists: null,
      uidvalidity: null,
    };
  }
}

async function fetchRaw(conn: ImapConnection, uid: string): Promise<Buffer> {
  const result = await conn.uid("FETCH", uid, "(BODY.PEEK[])");
  checkResponse(result, "FETCH raw message");
  for (const item of result.fetchItems) {
    if (item.literal && item.literal.length > 0) return item.literal;
  }
  // Inline (non-literal) bodies arrive in the untagged line text.
  for (const line of result.untagged) {
    const marker = "BODY[] ";
    const idx = line.indexOf(marker);
    if (idx >= 0) {
      const payload = line.slice(idx + marker.length).replace(/\)$/, "");
      if (payload) return Buffer.from(payload, "utf8");
    }
  }
  throw new MailError(
    `IMAP FETCH raw message returned no payload for UID ${uid}`,
  );
}

async function fetchFlags(
  conn: ImapConnection,
  uid: string,
): Promise<string | null> {
  let result: CommandResult;
  try {
    result = await conn.uid("FETCH", uid, "(FLAGS)");
  } catch {
    return null;
  }
  if (result.typ.toUpperCase() !== "OK") return null;
  const text = [
    ...result.untagged,
    ...result.fetchItems.map((i) => i.meta + i.suffix),
  ].join(" ");
  const match = /FLAGS \(([^)]*)\)/.exec(text);
  if (!match) return null;
  const flags = (match[1] as string)
    .split(/\s+/)
    .filter((flag) => flag && flag.toLowerCase() !== "\\recent");
  return flags.length > 0 ? `(${flags.join(" ")})` : null;
}

async function alreadyInTarget(
  conn: ImapConnection,
  opts: {
    sourceFolder: string;
    targetFolder: string;
    messageId: string;
    selectFolder: SelectFolder;
  },
): Promise<boolean> {
  if (!opts.messageId) return false;
  let targetSelected = false;
  try {
    await opts.selectFolder(conn, opts.targetFolder);
    targetSelected = true;
    const result = await conn.uid(
      "SEARCH",
      "HEADER",
      "Message-ID",
      quoteImap(opts.messageId),
    );
    return result.typ.toUpperCase() === "OK" && result.searchUids.length > 0;
  } catch {
    return false;
  } finally {
    if (targetSelected) {
      await opts.selectFolder(conn, opts.sourceFolder);
    }
  }
}

async function markSourceDeleted(
  conn: ImapConnection,
  uid: string,
  uidExpungeSupported: boolean,
): Promise<UidExpungeResult> {
  const result = await conn.uid("STORE", uid, "+FLAGS", "(\\Deleted)");
  checkResponse(result, "STORE \\Deleted");
  return uidExpunge(conn, uid, uidExpungeSupported);
}

function moveResult(opts: {
  uid: string;
  sourceFolder: string;
  targetFolder: string;
  via: string;
  expunge?: UidExpungeResult;
}): Record<string, unknown> {
  const result: Record<string, unknown> = {
    moved: true,
    uid: opts.uid,
    from: opts.sourceFolder,
    to: opts.targetFolder,
    via: opts.via,
  };
  if (!opts.expunge) return result;
  result.source_marked_deleted = true;
  result.expunged = opts.expunge.expunged;
  if (!opts.expunge.expunged) {
    result.cleanup_pending = true;
    if (!opts.expunge.attempted) {
      result.note =
        "copied to target and marked \\Deleted in source; the server " +
        "does not support UID EXPUNGE, so cleanup is deferred";
    } else {
      result.note =
        "copied to target and marked \\Deleted in source; UID " +
        "EXPUNGE did not complete, so cleanup is deferred";
      if (opts.expunge.detail) result.expunge_error = opts.expunge.detail;
    }
  }
  return result;
}

export async function moveMessageOnConnection(
  conn: ImapConnection,
  opts: {
    sourceFolder: string;
    uid: string;
    targetFolder: string;
    capabilities: ProviderCapabilities;
    selectFolder: SelectFolder;
    providerName: string;
    createTarget?: boolean;
  },
): Promise<Record<string, unknown>> {
  const sourceFolder = opts.sourceFolder.trim();
  const targetFolder = opts.targetFolder.trim();
  const uid = String(opts.uid);
  const caps = opts.capabilities;
  if (!sourceFolder || !targetFolder) {
    throw new MailError("Source and target folders must not be empty.");
  }
  if (sourceFolder.toLowerCase() === targetFolder.toLowerCase()) {
    throw new MailError("Source and target folders must be different.");
  }
  if (opts.createTarget ?? true) {
    await ensureFolder(conn, targetFolder);
  }
  const target = encodeFolder(targetFolder);
  const capabilityError = () =>
    new CapabilityError({
      operation: "move_message",
      providerName: opts.providerName,
      alternatives: [
        "Use `mark_messages` to mark the message",
        "Move the message manually in webmail",
      ],
    });

  if (caps.move) {
    const result = await tryUid(conn, "MOVE", uid, target);
    if (result.typ.toUpperCase() === "OK") {
      return moveResult({
        uid,
        sourceFolder,
        targetFolder,
        via: "uid_move",
      });
    }
  }
  if (caps.copy) {
    const result = await tryUid(conn, "COPY", uid, target);
    if (result.typ.toUpperCase() === "OK") {
      const expunge = await markSourceDeleted(conn, uid, caps.uidExpunge);
      return moveResult({
        uid,
        sourceFolder,
        targetFolder,
        via: "uid_copy",
        expunge,
      });
    }
  }
  if (!caps.append) {
    throw capabilityError();
  }
  const raw = await fetchRaw(conn, uid);
  const flags = await fetchFlags(conn, uid);
  let messageId: string;
  try {
    const headerText = raw.toString("utf8").split("\r\n\r\n")[0] ?? "";
    const match = /^Message-ID:\s*(.+)$/im.exec(headerText);
    messageId = match?.[1]?.trim() ?? "";
  } catch {
    messageId = "";
  }
  const exists = await alreadyInTarget(conn, {
    sourceFolder,
    targetFolder,
    messageId,
    selectFolder: opts.selectFolder,
  });
  if (!exists) {
    let appendResult: CommandResult;
    try {
      appendResult = await conn.append(target, flags, raw);
    } catch {
      appendResult = {
        typ: "NO",
        text: "",
        untagged: [],
        searchUids: [],
        fetchItems: [],
        exists: null,
        uidvalidity: null,
      };
    }
    if (appendResult.typ.toUpperCase() !== "OK") {
      throw capabilityError();
    }
  }
  await opts.selectFolder(conn, sourceFolder);
  const expunge = await markSourceDeleted(conn, uid, caps.uidExpunge);
  return moveResult({
    uid,
    sourceFolder,
    targetFolder,
    via: "fetch_append_delete",
    expunge,
  });
}

export { fetchRaw as _fetchRawForOps };
