import { join } from "node:path";

// TS reimplementation of the ReMe-light workspace memory contract:
// facts live as Markdown in the workspace (MEMORY.md plus dated
// entries under memory/), search is lexical by default and uses
// embeddings when an embedding endpoint is configured. File formats
// match the Python workspace layout so existing workspaces open as-is.

export interface MemoryEntry {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  source: string;
}

export interface EmbeddingProvider {
  embed(texts: string[]): Promise<number[][]>;
}

export function openAIEmbeddingProvider(opts: {
  baseUrl: string;
  apiKey: string;
  model?: string;
  fetchFn?: typeof fetch;
}): EmbeddingProvider {
  const doFetch = opts.fetchFn ?? fetch;
  return {
    async embed(texts: string[]): Promise<number[][]> {
      const res = await doFetch(
        `${opts.baseUrl.replace(/\/$/, "")}/embeddings`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: opts.model ?? "text-embedding-3-small",
            input: texts,
          }),
        },
      );
      if (!res.ok) throw new Error(`embeddings failed: ${res.status}`);
      const json = (await res.json()) as {
        data: Array<{ embedding: number[] }>;
      };
      return json.data.map((d) => d.embedding);
    },
  };
}

function parseEntries(markdown: string, source: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  let current: { textLines: string[]; createdAt: string } | null = null;
  const flush = (idHint: string) => {
    if (!current) return;
    const text = current.textLines.join("\n").trim();
    if (text) {
      entries.push({
        id: `${source}:${entries.length}`,
        text,
        tags: [],
        createdAt: current.createdAt,
        source: idHint,
      });
    }
    current = null;
  };
  for (const line of markdown.split("\n")) {
    const heading = line.match(/^##\s+(.*)$/);
    if (heading) {
      flush(source);
      current = { textLines: [], createdAt: "" };
      continue;
    }
    if (current) current.textLines.push(line);
    const date = line.match(/created:\s*(\S+)/i);
    if (date && current) current.createdAt = date[1]!;
  }
  flush(source);
  return entries;
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

export class MarkdownMemoryStore {
  private workspaceDir: string;
  private embedding: EmbeddingProvider | undefined;

  constructor(
    workspaceDir: string,
    opts: { embedding?: EmbeddingProvider } = {},
  ) {
    this.workspaceDir = workspaceDir;
    this.embedding = opts.embedding;
  }

  private async memoryFiles(): Promise<string[]> {
    const candidates = [join(this.workspaceDir, "MEMORY.md")];
    const dir = join(this.workspaceDir, "memory");
    const glob = new Bun.Glob("*.md");
    try {
      for await (const path of glob.scan({ cwd: dir, onlyFiles: true })) {
        candidates.push(join(dir, path));
      }
    } catch {
      // memory/ does not exist yet; MEMORY.md alone is valid.
    }
    return candidates;
  }

  async listEntries(): Promise<MemoryEntry[]> {
    const out: MemoryEntry[] = [];
    for (const file of await this.memoryFiles()) {
      const f = Bun.file(file);
      if (await f.exists()) out.push(...parseEntries(await f.text(), file));
    }
    return out;
  }

  async append(
    text: string,
    opts: { date?: string } = {},
  ): Promise<MemoryEntry> {
    const dir = join(this.workspaceDir, "memory");
    await Bun.$`mkdir -p ${dir}`.quiet();
    const date = opts.date ?? new Date().toISOString().slice(0, 10);
    const path = join(dir, `${date}.md`);
    const line = `\n## ${text.split("\n")[0]?.slice(0, 80) ?? "entry"}\n\n${text}\n`;
    const file = Bun.file(path);
    const existing = (await file.exists()) ? await file.text() : `# ${date}\n`;
    await Bun.write(path, existing + line);
    return {
      id: `${path}:${Date.now()}`,
      text,
      tags: [],
      createdAt: new Date().toISOString(),
      source: path,
    };
  }

  async search(
    query: string,
    limit = 10,
  ): Promise<Array<MemoryEntry & { score: number }>> {
    const entries = await this.listEntries();
    if (entries.length === 0) return [];
    if (this.embedding) {
      const [queryVec] = await this.embedding.embed([query]);
      const vecs = await this.embedding.embed(entries.map((e) => e.text));
      return entries
        .map((entry, i) => ({ ...entry, score: cosine(queryVec!, vecs[i]!) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    }
    const q = tokens(query);
    return entries
      .map((entry) => {
        const t = tokens(entry.text);
        let hits = 0;
        for (const token of q) if (t.has(token)) hits += 1;
        return { ...entry, score: q.size === 0 ? 0 : hits / q.size };
      })
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}
