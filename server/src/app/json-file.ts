import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const pending = new Map<string, Promise<void>>();
export type JsonWriter = (payload: unknown) => Promise<void>;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Serialize the entire read-modify-write, including reads used to compute toggles.
export async function withJsonFile<T>(
  file: string,
  operation: (write: JsonWriter) => Promise<T>,
): Promise<T> {
  const path = resolve(file);
  const previous = pending.get(path);
  let release!: () => void;
  const current = new Promise<void>((done) => {
    release = done;
  });
  pending.set(path, current);
  await previous;
  try {
    return await operation(async (payload) => {
      await mkdir(dirname(path), { recursive: true });
      const temp = path + ".tmp-" + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(payload, null, 2), "utf8");
        await rename(temp, path);
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    });
  } finally {
    release();
    if (pending.get(path) === current) pending.delete(path);
  }
}
export function writeJsonAtomic(file: string, payload: unknown) {
  return withJsonFile(file, (write) => write(payload));
}
type Doc = Record<string, unknown>;
export function patchJson(
  file: string,
  fallback: Doc,
  patch: (current: Doc) => Doc,
) {
  return withJsonFile(file, async (write) => {
    let current: Doc;
    try {
      current = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      current = fallback;
    }
    const updated = patch(current);
    await write(updated);
    return updated;
  });
}
