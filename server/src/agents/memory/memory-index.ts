import { hash, localDate, lifecycle, readFact, isManaged } from "./facts.ts";
export interface RecallContext {
  session: string;
  turn: string;
  followUp: boolean;
}
interface Recall {
  source: string;
  turn: string;
  reason: string;
  at: string;
  score: number;
}
import { Database } from "bun:sqlite";
import { mkdirSync, lstatSync } from "node:fs";
import { readdir, lstat, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { parseFrontmatter } from "../skill-system/store.ts";
import type { ReMeLightSettings } from "./memory-config.ts";
import { embed, rerank } from "./model-search.ts";
import { cosine } from "../../memory/markdown-memory.ts";

// Python str.casefold() expands a few characters (ß→ss, ﬀ→ff, …)
// that JS toLowerCase leaves unchanged; cover the expansions so
// canonical tags match for the same inputs.
const CASEFOLD_EXPANSIONS: Record<string, string> = {
  ß: "ss",
  ẞ: "ss",
  ﬀ: "ff",
  ﬁ: "fi",
  ﬂ: "fl",
  ﬃ: "ffi",
  ﬄ: "ffl",
  ﬅ: "st",
  ﬆ: "st",
  ſ: "s",
  ϰ: "κ",
  µ: "μ",
};

export function casefoldTag(raw: string): string {
  let out = "";
  for (const ch of raw) {
    out += CASEFOLD_EXPANSIONS[ch] ?? ch.toLowerCase();
  }
  return out;
}

export function canonicalTag(rawTag: string): string {
  return casefoldTag(rawTag.trim().split(/\s+/).filter(Boolean).join("_"));
}

export interface MemoryFileNode {
  path: string;
  name: string;
  description: string;
  modifiedAt: number;
  tags: string[];
  links: string[];
}

export function memoryPath(ws: string, relative: string) {
  let path = ws;
  for (const part of relative.split("/")) {
    if (!part || part === "." || part === ".." || part.includes("\\"))
      throw Error("Invalid memory path");
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error("Symlink in memory path");
  }
  return path;
}

function terms(text: string) {
  const matches =
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu) ?? [];
  const result = new Set<string>();
  for (const word of matches) {
    if (!/^\p{Script=Han}/u.test(word)) {
      result.add(word);
      continue;
    }
    const chars = Array.from(word);
    for (const [i, ch] of chars.entries()) {
      if (!"我你他的是了在有和吗什么啊呢请问".includes(ch)) result.add(ch);
      if (i) result.add(chars[i - 1] + ch);
    }
  }
  return [...result];
}
interface Chunk {
  id: number;
  path: string;
  text: string;
  line: number;
  vector: Uint8Array | null;
  rank: number;
  reason?: string;
}
interface FileMeta {
  path: string;
  stamp: string;
  bytes: number;
  expires: string | null;
}
const SEMANTIC_CANDIDATE_LIMIT = 500;

export class MemoryIndex {
  readonly db: Database;
  private queries = new Map<string, number[]>();
  private tail: Promise<void> = Promise.resolve();
  private lastRefreshAt = 0;
  private lastRefreshKey = "";
  constructor(
    private ws: string,
    private config: ReMeLightSettings,
    private zone = "UTC",
  ) {
    const path = memoryPath(ws, config.metadataDir + "/memory.sqlite");
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, stamp TEXT,bytes INTEGER,tags TEXT,scope TEXT,node TEXT);
 CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT,line INTEGER,text TEXT,vector BLOB,model TEXT);
 CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
 CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(tokens);
 CREATE TABLE IF NOT EXISTS forgotten(id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS recalls(path TEXT,source TEXT,turn TEXT,reason TEXT,score REAL,at TEXT);
 CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT);`);
  }
  blocked(ids: string[]) {
    return ids.some(
      (id) => !!this.db.query("SELECT 1 FROM forgotten WHERE id=?").get(id),
    );
  }
  forget(path: string, ids: string[]) {
    this.db.transaction(() => {
      for (const id of ids)
        this.db.query("INSERT OR IGNORE INTO forgotten VALUES(?)").run(id);
      this.db.query("DELETE FROM recalls WHERE path=?").run(path);
    })();
  }
  invalidate(path: string) {
    return this.lock(async () => {
      this.queries.clear();
      this.db.query("DELETE FROM recalls WHERE path=?").run(path);
      await this.refresh("incremental", false, true);
    });
  }
  traces() {
    const traces = new Map<string, Recall[]>();
    for (const row of this.db
      .query<Recall & { path: string }, []>(
        "SELECT path,source,turn,reason,score,at FROM recalls ORDER BY rowid DESC LIMIT 500",
      )
      .all()) {
      const { path, ...trace } = row;
      const history = traces.get(path) ?? [];
      if (history.length < 5) history.push(trace);
      traces.set(path, history);
    }
    return traces;
  }
  record(
    hits: { path: string; score: number; reason?: string }[],
    context: RecallContext,
  ) {
    this.db.transaction(() => {
      for (const hit of hits) {
        const path = hit.path.replace(/:\d+$/, "");
        if (!isManaged(path)) continue;
        this.db
          .query("INSERT INTO recalls VALUES(?,?,?,?,?,?)")
          .run(
            path,
            hash(context.session),
            context.turn,
            (context.followUp ? "context+" : "") + (hit.reason ?? "keyword"),
            hit.score,
            new Date().toISOString(),
          );
      }
      this.db.run(
        "DELETE FROM recalls WHERE rowid <= (SELECT max(rowid)-500 FROM recalls)",
      );
    })();
  }
  async close() {
    await this.tail;
    this.db.close();
  }
  private lock<T>(fn: () => Promise<T>) {
    const work = this.tail.then(fn);
    this.tail = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  private async refresh(
    mode = "incremental",
    resources = false,
    force = false,
  ) {
    const key = mode + ":" + String(resources);
    if (
      !force &&
      mode === "incremental" &&
      Date.now() - this.lastRefreshAt < 2000 &&
      this.lastRefreshKey === key
    )
      return;
    const today = localDate(this.zone);
    const previous = new Map(
      this.db
        .query<FileMeta, []>(
          "SELECT path,stamp,bytes,json_extract(node,'$.until') AS expires FROM files",
        )
        .all()
        .map((f) => [f.path, f]),
    );
    const roots = new Set([
      "MEMORY.md",
      this.config.dailyDir,
      this.config.digestDir,
    ]);
    const memoryRoots = [...roots];
    const isResource = (path: string) =>
      path.startsWith("resources/") &&
      !memoryRoots.some((root) => path.startsWith(root + "/"));
    if (!resources)
      for (const path of previous.keys())
        if (isResource(path) && previous.get(path)?.stamp.endsWith(":true"))
          previous.delete(path);
    const changed = new Map<
      string,
      {
        stamp: string;
        bytes: number;
        body: string;
        modifiedAt: number;
        metadataOnly: boolean;
      }
    >();
    const walk = async (path: string): Promise<void> => {
      const absolute = join(this.ws, path);
      const info = await lstat(absolute).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        },
      );
      if (!info || info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        const entries = await readdir(absolute, { withFileTypes: true });
        const files = entries.filter(
          (item) => item.isFile() && item.name.endsWith(".md"),
        );
        for (let i = 0; i < files.length; i += 32) {
          await Promise.all(
            files.slice(i, i + 32).map((item) => walk(path + "/" + item.name)),
          );
        }
        for (const dir of entries)
          if (dir.isDirectory()) await walk(path + "/" + dir.name);
      } else if (info.isFile()) {
        const stamp = [
          "v3",
          info.mtimeMs,
          info.size,
          info.ctimeMs,
          isResource(path),
        ].join(":");
        const prior = previous.get(path);
        const unchanged =
          prior?.stamp === stamp && (!prior.expires || prior.expires > today);
        if (mode === "tag" || !unchanged)
          changed.set(path, {
            stamp,
            modifiedAt: info.mtimeMs / 1000,
            metadataOnly: unchanged && mode === "tag",
            bytes: info.size,
            body: await readFile(absolute, "utf8"),
          });
        previous.delete(path);
      }
    };
    if (resources) roots.add("resources");
    for (const root of roots) {
      memoryPath(this.ws, root);
      await walk(root);
    }
    if (!previous.size && !changed.size) {
      this.lastRefreshAt = Date.now();
      this.lastRefreshKey = key;
      return;
    }
    this.db.transaction(() => {
      for (const path of [...previous.keys(), ...changed.keys()]) {
        if (changed.get(path)?.metadataOnly) continue;
        this.db
          .query(
            "DELETE FROM words WHERE rowid IN (SELECT id FROM chunks WHERE path=?)",
          )
          .run(path);
        this.db.query("DELETE FROM chunks WHERE path=?").run(path);
        this.db.query("DELETE FROM files WHERE path=?").run(path);
      }
      for (const [
        path,
        { stamp, bytes, body, modifiedAt, metadataOnly },
      ] of changed) {
        const { metadata, content } = parseFrontmatter(body);
        const fact = isManaged(path) ? readFact(path, body) : null;
        const state = fact ? lifecycle(fact, today) : null;
        const until =
          fact &&
          !fact.expires &&
          state === "active" &&
          Number.isFinite(Date.parse(fact.date))
            ? new Date(
                Date.parse(fact.date) +
                  (fact.importance <= 2 ? 30 : 180) * 86400000,
              )
                .toISOString()
                .slice(0, 10)
            : "";
        const expiry =
          fact && state !== "expired" && !fact.pinned
            ? [until, fact.expires].filter(Boolean).sort()[0]
            : undefined;
        const raw = metadata.memory_tags ?? metadata.tags;
        const tags = Array.isArray(raw)
          ? [
              ...new Set(
                raw.map((t) => canonicalTag(String(t))).filter(Boolean),
              ),
            ]
          : [];
        const node: MemoryFileNode = {
          path,
          name: typeof metadata.name === "string" ? metadata.name : "",
          description:
            typeof metadata.description === "string"
              ? metadata.description
              : "",
          modifiedAt,
          tags,
          links: body.match(/\[\[[^\]\n]+\]\]/g) ?? [],
        };
        const scope = path.match(/\/channels\/([a-f0-9]{32})\//)?.[1] ?? "";
        this.db.query("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)").run(
          path,
          stamp,
          bytes,
          JSON.stringify(tags),
          scope,
          JSON.stringify({
            ...node,
            until: expiry,
            since: state === "active" ? fact?.date : undefined,
            weight: fact
              ? fact.pinned
                ? 1.25
                : 1 +
                  (fact.importance - 3) * 0.04 +
                  Math.min(0.09, (fact.confirmations - 1) * 0.03)
              : 1,
          }),
        );
        if (metadataOnly || isResource(path) || state === "expired") continue;
        // Generated journals are references. Indexing them as facts can resurrect an old value.
        if (
          body.startsWith("<!-- qwenpaw -->") &&
          path.startsWith(this.config.digestDir + "/auto_dream/")
        )
          continue;
        const offset = body.slice(0, body.indexOf(content)).split("\n").length;
        let line = offset;
        let last = 0;
        const searchable = content.replace(
          /^- \[\[.*?\/facts\/qp-[0-9a-f]{32}\.md\|.*?\]\]$/gm,
          "",
        );
        for (const match of searchable.matchAll(
          /[^\n]+(?:\n(?!\n|#{1,6} )[^\n]+)*/g,
        )) {
          line += searchable.slice(last, match.index).split("\n").length - 1;
          last = match.index;
          let chunkLine = line;
          for (let i = 0; i < match[0].length; i += 720) {
            if (i)
              chunkLine += match[0].slice(i - 720, i).split("\n").length - 1;
            const text = match[0].slice(i, i + 800).trim();
            if (!text || /^# \d{4}-\d\d-\d\d$/.test(text)) continue;
            const id = this.db
              .query("INSERT INTO chunks(path,line,text) VALUES(?,?,?)")
              .run(path, chunkLine, text).lastInsertRowid;
            this.db
              .query("INSERT INTO words(rowid,tokens) VALUES(?,?)")
              .run(id, terms(text).join(" "));
          }
        }
      }
    })();
    this.lastRefreshAt = Date.now();
    this.lastRefreshKey = key;
  }
  inventory() {
    return this.lock(async () => {
      await this.refresh("incremental", false, true);
      return this.db
        .query<{ path: string; bytes: number; revision: string | null }, []>(
          "SELECT path,bytes,revision FROM files LEFT JOIN generated USING(path) ORDER BY path",
        )
        .all()
        .filter(
          (f) =>
            f.path === "MEMORY.md" ||
            f.path.startsWith(this.config.dailyDir + "/") ||
            f.path.startsWith(this.config.digestDir + "/"),
        );
    });
  }
  databaseBytes() {
    return lstatSync(
      memoryPath(this.ws, this.config.metadataDir + "/memory.sqlite"),
    ).size;
  }
  compact() {
    return this.lock(async () => {
      this.queries.clear();
      await this.refresh("incremental", false, true);
      this.db.exec(
        "DELETE FROM generated WHERE path NOT IN (SELECT path FROM files); DELETE FROM recalls WHERE path NOT IN (SELECT path FROM files); PRAGMA optimize;",
      );
      if (
        this.db
          .query<{ freelist_count: number }, []>("PRAGMA freelist_count")
          .get()!.freelist_count > 0
      )
        this.db.exec("VACUUM");
    });
  }
  nodes() {
    return this.lock(async () => {
      await this.refresh("incremental", true);
      return this.db
        .query<{ node: string }, []>("SELECT node FROM files ORDER BY path")
        .all()
        .map((r) => JSON.parse(r.node) as MemoryFileNode);
    });
  }
  private get model() {
    const c = this.config.embedding;
    return JSON.stringify([
      c.backend,
      c.baseUrl,
      c.modelName,
      c.dimensions,
      c.useDimensions,
      c.maxInputLength,
    ]);
  }
  private async vectors(force: boolean, scope?: string) {
    const cfg = this.config.embedding;
    const rows = this.db
      .query<Chunk, [number, string, string | null, string | null, number]>(
        "SELECT c.id,c.text FROM chunks c JOIN files f USING(path) WHERE (? OR model IS NOT ?) AND (? IS NULL OR scope=?) ORDER BY c.id DESC LIMIT ?",
      )
      .all(
        Number(force),
        this.model,
        scope ?? null,
        scope ?? null,
        force ? -1 : cfg.maxBatchSize,
      );
    if (!rows.length) return;
    // Stage batches separately so a failed provider call cannot leave a mixed vector space.
    this.db.run(
      "CREATE TEMP TABLE staged_vectors(id INTEGER PRIMARY KEY,vector BLOB)",
    );
    try {
      for (let i = 0; i < rows.length; i += cfg.maxBatchSize) {
        const batch = rows.slice(i, i + cfg.maxBatchSize);
        const vectors = await embed(
          cfg,
          batch.map((r) => r.text),
        );
        this.db.transaction(() =>
          batch.forEach((r, j) =>
            this.db
              .query("INSERT INTO staged_vectors VALUES(?,?)")
              .run(r.id, new Uint8Array(Float32Array.from(vectors[j]!).buffer)),
          ),
        )();
      }
      this.db
        .query(
          "UPDATE chunks SET vector=s.vector,model=? FROM staged_vectors s WHERE chunks.id=s.id",
        )
        .run(this.model);
    } finally {
      this.db.run("DROP TABLE staged_vectors");
    }
  }
  rebuild(scope: string) {
    return this.lock(async () => {
      if (!["all", "embedding", "tag", "bm25"].includes(scope))
        throw Error("Invalid reindex scope");
      const cfg = this.config.embedding;
      const enabled = cfg.baseUrl && cfg.modelName;
      if (scope === "embedding" && !enabled)
        throw Error("Embedding service is not configured");
      await this.refresh(
        scope === "all" ? "tag" : scope,
        scope === "tag" || scope === "all",
      );
      if (scope === "bm25" || scope === "all") {
        this.db.transaction(() => {
          this.db.run("DELETE FROM words");
          for (const row of this.db
            .query<{ id: number; text: string }, []>(
              "SELECT id,text FROM chunks",
            )
            .iterate()) {
            this.db
              .query("INSERT INTO words(rowid,tokens) VALUES(?,?)")
              .run(row.id, terms(row.text).join(" "));
          }
        })();
      }
      if (enabled && (scope === "all" || scope === "embedding")) {
        this.queries.clear();
        await this.vectors(true);
      }
    });
  }
  size() {
    return this.lock(async () => {
      await this.refresh("incremental", true);
      return this.db
        .query<{ bytes: number }, []>(
          "SELECT coalesce(sum(bytes),0) AS bytes FROM files",
        )
        .get()!.bytes;
    });
  }
  search(query: string, limit: number, tags: string[], scope: string) {
    return this.lock(async () => {
      await this.refresh();
      const { embedding, reranker } = this.config;
      const count = Math.min(
        100,
        limit *
          (reranker.enabled ? Math.max(1, reranker.candidateMultiplier) : 2),
      );
      const filter =
        "scope=? AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(f.tags) WHERE value IN (SELECT value FROM json_each(?))))";
      const params = [scope, JSON.stringify(tags), JSON.stringify(tags)];
      const scores = new Map<number, Chunk>();
      const tokens = terms(query).slice(0, 100);
      if (tokens.length) {
        const rows = this.db
          .query<Chunk, (string | number)[]>(
            "SELECT c.id,c.path,c.line,c.text,bm25(words) AS rank FROM words JOIN chunks c ON c.id=words.rowid JOIN files f USING(path) WHERE words MATCH ? AND " +
              filter +
              " ORDER BY rank,c.id DESC LIMIT ?",
          )
          .all(tokens.map((t) => '"' + t + '"').join(" OR "), ...params, count);
        for (const row of rows) {
          const matches = new Set(terms(row.text));
          row.rank = row.text.toLowerCase().includes(query.toLowerCase())
            ? 1
            : tokens.filter((t) => matches.has(t)).length / tokens.length;
          if (
            row.rank === 1 ||
            !/^\p{Script=Han}{2,}$/u.test(query) ||
            tokens.some((t) => t.length > 1 && matches.has(t))
          )
            scores.set(row.id, row);
        }
      }
      if (
        !this.config.needsReindex &&
        embedding.baseUrl &&
        embedding.modelName
      ) {
        try {
          await this.vectors(false, scope);
          let vector = this.queries.get(query);
          if (!vector) {
            vector = (await embed(embedding, [query]))[0]!;
            if (embedding.cacheSize > 0) {
              if (this.queries.size >= embedding.cacheSize)
                this.queries.delete(this.queries.keys().next().value!);
              this.queries.set(query, vector);
            }
          }
          const candidateIds = new Set<number>(scores.keys());
          for (const row of this.db
            .query<{ id: number }, [string, string, string, string, number]>(
              "SELECT c.id FROM chunks c JOIN files f USING(path) WHERE model=? AND " +
                filter +
                " ORDER BY c.id DESC LIMIT ?",
            )
            .iterate(
              this.model,
              ...(params as [string, string, string]),
              SEMANTIC_CANDIDATE_LIMIT,
            ))
            candidateIds.add(row.id);
          const ids = [...candidateIds];
          const rows = ids.length
            ? this.db
                .query<Chunk, (number | string)[]>(
                  "SELECT c.* FROM chunks c JOIN files f USING(path) WHERE c.id IN (" +
                    ids.map(() => "?").join(",") +
                    ") AND model=? AND " +
                    filter,
                )
                .all(...([...ids, this.model, ...params] as never[]))
            : [];
          for (const row of rows) {
            if (!row.vector) continue;
            const sim = cosine(
              vector!,
              new Float32Array(row.vector.slice().buffer),
            );
            if (sim >= 0.5)
              scores.set(row.id, {
                ...row,
                reason: scores.has(row.id) ? "keyword+semantic" : "semantic",
                vector: null,
                rank: Math.max(scores.get(row.id)?.rank ?? 0, sim),
              });
          }
        } catch {
          console.warn("Memory embedding unavailable, using keyword matches");
        }
      }
      let ranked = [...scores.values()]
        .sort((a, b) => b.rank - a.rank || b.id - a.id)
        .slice(0, count);
      if (reranker.enabled && ranked.length) {
        try {
          const order = await rerank(
            reranker,
            query,
            ranked.map((r) => r.text),
          );
          ranked = order.map(({ index, score }) => ({
            ...ranked[index]!,
            reason: (ranked[index]!.reason ?? "keyword") + "+rerank",
            rank: score,
          }));
        } catch {
          console.warn("Memory reranking unavailable, keeping retrieval order");
        }
      }
      const today = Date.parse(localDate(this.zone));
      const weighted = ranked
        .map((row) => {
          const meta = this.db
            .query<
              { weight: number; since: string | null; until: string | null },
              [string]
            >(
              "SELECT json_extract(node,'$.weight') AS weight,json_extract(node,'$.since') AS since,json_extract(node,'$.until') AS until FROM files WHERE path=?",
            )
            .get(row.path);
          const start = Date.parse(meta?.since ?? "");
          const end = Date.parse(meta?.until ?? "");
          const fraction =
            end > start
              ? Math.max(0, Math.min(1, (today - start) / (end - start)))
              : 0;
          const weight = (meta?.weight ?? 1) * (1 - 0.2 * fraction);
          return {
            ...row,
            order: row.rank + Math.abs(row.rank) * (weight - 1),
          };
        })
        .sort((a, b) => b.order - a.order);
      return weighted.slice(0, limit).map((r) => ({
        reason: r.reason ?? "keyword",
        path: r.path + ":" + r.line,
        text: r.text,
        score: r.rank,
      }));
    });
  }
}
