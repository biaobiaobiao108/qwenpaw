# Long-term memory

Open Memory in the Agent configuration page in Console. The built-in `remelight` backend stores memory in the Agent workspace. Selecting `none` stops the manager and preserves existing files. Saved changes apply to subsequent requests.

When you switch Agents, pending saves apply only to the original Agent. Copies receive independently encrypted credentials for embedding and reranking services.

## Writing and correcting facts

The default interval is five ordinary conversation turns. A request starting with “Remember” or “Please remember” can trigger an earlier submission. Set `auto_memory_interval` to zero to disable periodic writes. In Console, `/reme auto_memory count=2` submits the last two reply groups. Manual commands and context compression can trigger additional writes.

Extraction uses the Agent's primary model unless you select a dedicated `memory_model`. It can return an empty list when there are no durable preferences, facts or decisions. Automatic jobs exclude tool results and reasoning. Images are off by default. Failed model calls and invalid responses get up to three attempts. SQLite retains failed jobs for replay at the next manager startup. Before changing models, check that the new provider can receive pending data.

| Default location | Purpose |
| --- | --- |
| `MEMORY.md` | Core memory maintained directly by you and the Agent |
| `memory/YYYY-MM-DD.md` | Daily notes and links dated in your configured timezone |
| `digest/facts/qp-*.md` | Model-managed facts updated by stable subject key |
| `digest/auto_dream/` | Historical daily summaries |
| `mem_metadata/memory.sqlite` | Full-text index, vectors and pending tasks |

Set `daily_dir`, `digest_dir` and `metadata_dir` to relative workspace paths. Changing directories does not migrate existing data. Let pending tasks finish and back up the workspace first. Keep databases that contain pending tasks. Transcripts saved by older versions remain in their original files.

## Memory center

Open Memory center in the Agent's Memory settings to search extracted facts, follow source chats and related facts, and inspect reasons for the last five retrievals. The database keeps up to 500 retrieval records. Automatic retrieval can use the previous two user messages for follow-ups. Model references and shared tags link facts within the same scope. When automatic memory notifications are enabled, new Console facts can include a discovered connection.

Explicit corrections can update a fact across different keys. Ambiguous changes and changes to pinned or manually edited facts leave the original searchable until you accept or dismiss the proposal. Check important facts against their sources because the model can miss conflicts.

Without an explicit expiry, importance levels 1 and 2 last 30 days and level 3 lasts 180 days. Level 4 or higher and three confirmations each qualify for long-term retention. Ordinary facts gradually lose ranking weight. An explicit date is the first invalid day. Pinning suspends expiry. Expired facts remain editable. Generated Auto-Dream archives are excluded from fact retrieval.

Forget removes the fact file, journal references and retrieval logs. The current metadata database keeps scoped fingerprints of keys and content to block automatic rewrites. Rephrasing both can evade matching. Original chats, handwritten notes, past summaries, notifications and backups remain.

## Storage

Open Storage in Memory center. Each Agent stores its own policy. Automatic cleanup runs at 03:00 in the user’s time zone while the service and memory manager are running. Manual cleanup remains available when automatic cleanup is off.

| Content | Default policy |
| --- | --- |
| Expired automatic facts | Delete 30 days after expiry |
| Generated daily journals | Keep for 90 days |
| Generated Auto-Dream, paper and finance summaries | Keep for 365 days |
| Long-term facts | Every 90 days, flag duplicate subjects or content within a scope and facts unconfirmed for a year under Needs review |

Cleanup protects pinned, manually maintained and pending facts. Files must match their recorded generation fingerprints. Cleanup removes stale index entries and links from generated journals and compacts SQLite when free pages exist. Evicted content can be learned again. Use Forget to block identical content.

Usage includes memory Markdown files and the memory database. The default warning threshold is 1024 MiB. Daily checks notify the inbox when usage first reaches the threshold, subject to inbox settings. Warnings allow writes to continue. Estimated savings cover eligible files only. Save any policy changes, review the estimate and confirm permanent deletion. Cleanup cannot be undone.

## Retrieval and privacy

The `memory_search` tool is available by default. Optional automatic recall inserts up to two excerpts by default before the model handles a normal turn. The `memory_search_enabled` tool switch is independent of automatic recall. Search reads `MEMORY.md` and Markdown under the daily and digest directories. It returns paths, line numbers and excerpts within a combined 6,000-character limit. Skill directories are outside the default search roots. Automatic tags populate `memory_tags`, which you can also edit manually.

Local search uses SQLite FTS5 with individual and adjacent pairs of Chinese characters. Optional embedding services receive memory excerpts and queries. Rerankers receive queries and candidate excerpts. Use trusted services only. Keyword search remains available during outages. Console sessions share the Agent's memory. Built-in channel writes and retrieval are scoped by channel, user and session under `channels/<identifier>/`. These limits apply to memory operations. Workspace file tools have separate permissions. Use separate Agents for distinct trust boundaries.

Enter the embedding model, endpoint, key and dimensions in Console. Embedding and reranking services can be tested separately. OpenAI-compatible endpoints accept a base URL or a full `/embeddings` URL; reranking accepts a base URL or a full `/rerank` URL. Changes save automatically. Service keys are encrypted in the secrets volume. Re-enter the key when changing endpoints. After changing models or dimensions, undo the pending change or rebuild the embedding index. Local search runs until the rebuild succeeds. If it fails, check the endpoint, key and dimensions before retrying.

## Scheduled maintenance

- Auto-Dream runs at 23:00 local time by default and summarizes that day's journal and updated facts. Use `/reme auto_dream` in Console to run it manually.
- Daily Paper is off by default. It reads Hugging Face Daily Papers or the configured mirror and writes summaries under `digest/daily_paper/`.
- Finance digests are off by default. This job requests CLS items for the configured time window from Google News RSS and summarizes matching topics under `digest/auto_fin/`. The feed does not supply full articles.

Check job status and storage usage in Console. Use `/reme help` for available commands. [Proactive interaction](./memory-evolving-and-proactive) runs separately.

## Live model evaluation

Run `bun scripts/evaluate-memory.ts` with the Responses base URL (including /v1), model and key in the environment. It uses synthetic conversations in a temporary workspace to check extraction, corrections and six top-one retrieval cases.

`MEMORY_EVAL_URL`, `MEMORY_EVAL_MODEL`, `MEMORY_EVAL_KEY`

Optional service variables are listed below.

- `MEMORY_EVAL_EMBEDDING_URL`, `MEMORY_EVAL_EMBEDDING_MODEL`, `MEMORY_EVAL_EMBEDDING_KEY`, `MEMORY_EVAL_DIMENSIONS`
- `MEMORY_EVAL_RERANK_URL`, `MEMORY_EVAL_RERANK_MODEL`, `MEMORY_EVAL_RERANK_KEY`
