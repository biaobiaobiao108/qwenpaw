import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

// Port of src/qwenpaw/user_assets/avatars.py: same sqlite file and
// schema, original bytes kept, bounded history of 12, 2 MiB limit.
// Python validates with Pillow (format + pixel limit + verify);
// here format and dimensions come from header parsers for
// PNG/JPEG/WEBP/GIF. Truncated-image detection differs: Pillow's
// verify() catches corrupt payloads this port accepts.

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_HISTORY_LIMIT = 12;
export const AVATAR_MAX_PIXELS = 16_777_216;

const FORMATS: Record<string, string> = {
  PNG: "image/png",
  JPEG: "image/jpeg",
  WEBP: "image/webp",
  GIF: "image/gif",
};

export interface AvatarHistoryItem {
  id: string;
  mime: string;
  created_at: string;
}

export interface AvatarProfile {
  selected: string | null;
  history: AvatarHistoryItem[];
}

export class AvatarError extends Error {}
export class AvatarNotFoundError extends Error {}

export function sniffImage(
  data: Uint8Array,
): { format: string; width: number; height: number } | null {
  // PNG: 8-byte signature, IHDR width/height big-endian at 16/20.
  if (
    data.length >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return {
      format: "PNG",
      width: view.getUint32(16),
      height: view.getUint32(20),
    };
  }
  // GIF: logical screen width/height little-endian at 6/8.
  if (
    data.length >= 10 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38
  ) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return {
      format: "GIF",
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    };
  }
  // WEBP: RIFF....WEBP + chunk header.
  if (
    data.length >= 21 &&
    ascii(data, 0, 4) === "RIFF" &&
    ascii(data, 8, 4) === "WEBP"
  ) {
    const chunk = ascii(data, 12, 4);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (chunk === "VP8X" && data.length >= 30) {
      return {
        format: "WEBP",
        width: 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16)),
        height: 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16)),
      };
    }
    if (chunk === "VP8 " && data.length >= 30) {
      const w = view.getUint16(26, true) & 0x3fff;
      const h = view.getUint16(28, true) & 0x3fff;
      return { format: "WEBP", width: w, height: h };
    }
    if (chunk === "VP8L" && data.length >= 25) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { format: "WEBP", width, height };
    }
    return { format: "WEBP", width: 0, height: 0 };
  }
  // JPEG: scan segments for SOF0..SOF15 (except DHT/DAC/JPG).
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = data[i + 1]!;
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        i += 2;
        continue;
      }
      const len = (data[i + 2]! << 8) | data[i + 3]!;
      if (len < 2) return null;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        const height = (data[i + 5]! << 8) | data[i + 6]!;
        const width = (data[i + 7]! << 8) | data[i + 8]!;
        return { format: "JPEG", width, height };
      }
      i += 2 + len;
    }
  }
  return null;
}

function ascii(data: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...data.subarray(start, start + length));
}

export class AvatarStore {
  readonly database: string;

  constructor(database: string) {
    this.database = database;
    Bun.spawnSync(["mkdir", "-p", dirname(database)]);
    const db = this.connect();
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS avatar_images (" +
          "owner TEXT NOT NULL, id TEXT NOT NULL," +
          "mime TEXT NOT NULL," +
          "data BLOB NOT NULL, created_at TEXT NOT NULL," +
          "PRIMARY KEY(owner, id));" +
          "CREATE TABLE IF NOT EXISTS avatar_selection (" +
          "owner TEXT PRIMARY KEY, image_id TEXT);",
      );
    } finally {
      db.close();
    }
  }

  private connect(): Database {
    return new Database(this.database, { create: true });
  }

  profile(owner: string): AvatarProfile {
    const db = this.connect();
    try {
      const selected = db
        .query("SELECT image_id FROM avatar_selection WHERE owner = ?")
        .get(owner) as { image_id: string | null } | null;
      const history = db
        .query(
          "SELECT id, mime, created_at FROM avatar_images WHERE owner = ? ORDER BY created_at DESC, id",
        )
        .all(owner) as AvatarHistoryItem[];
      return {
        selected: selected ? selected.image_id : null,
        history: history.map((r) => ({
          id: String(r.id),
          mime: String(r.mime),
          created_at: String(r.created_at),
        })),
      };
    } finally {
      db.close();
    }
  }

  upload(owner: string, data: Uint8Array): AvatarProfile {
    if (!data.length || data.length > AVATAR_MAX_BYTES) {
      throw new AvatarError(
        `Image must be between 1 byte and ${AVATAR_MAX_BYTES}`,
      );
    }
    const sniffed = sniffImage(data);
    const mime = sniffed ? FORMATS[sniffed.format] : undefined;
    // Python raises "Invalid image" only for decode failures and
    // "Unsupported image format or size" for format/pixel checks;
    // both surface as HTTP 422 with this message distinction kept.
    if (!sniffed) throw new AvatarError("Invalid image");
    if (
      !mime ||
      sniffed.width <= 0 ||
      sniffed.height <= 0 ||
      sniffed.width * sniffed.height > AVATAR_MAX_PIXELS
    ) {
      throw new AvatarError("Unsupported image format or size");
    }
    const identifier = createHash("sha256").update(data).digest("hex");
    const created = new Date().toISOString();
    const db = this.connect();
    try {
      db.transaction(() => {
        db.query(
          "INSERT OR REPLACE INTO avatar_images VALUES (?, ?, ?, ?, ?)",
        ).run(owner, identifier, mime, data, created);
        db.query("INSERT OR REPLACE INTO avatar_selection VALUES (?, ?)").run(
          owner,
          identifier,
        );
        db.query(
          "DELETE FROM avatar_images WHERE owner = ? AND id NOT IN " +
            "(SELECT id FROM avatar_images WHERE owner = ? ORDER BY created_at DESC, id LIMIT ?)",
        ).run(owner, owner, AVATAR_HISTORY_LIMIT);
      })();
    } finally {
      db.close();
    }
    return this.profile(owner);
  }

  select(owner: string, identifier: string | null): AvatarProfile {
    const db = this.connect();
    try {
      db.transaction(() => {
        if (identifier) {
          const found = db
            .query("SELECT 1 FROM avatar_images WHERE owner = ? AND id = ?")
            .get(owner, identifier);
          if (!found) throw new AvatarNotFoundError(identifier);
        }
        db.query("INSERT OR REPLACE INTO avatar_selection VALUES (?, ?)").run(
          owner,
          identifier,
        );
      })();
    } finally {
      db.close();
    }
    return this.profile(owner);
  }

  image(owner: string, identifier: string): { data: Uint8Array; mime: string } {
    const db = this.connect();
    try {
      const row = db
        .query(
          "SELECT data, mime FROM avatar_images WHERE owner = ? AND id = ?",
        )
        .get(owner, identifier) as { data: Uint8Array; mime: string } | null;
      if (!row) throw new AvatarNotFoundError(identifier);
      return { data: new Uint8Array(row.data), mime: String(row.mime) };
    } finally {
      db.close();
    }
  }
}
