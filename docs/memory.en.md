# Long-term memory

Open Memory in the Agent configuration page in Console. The built-in `remelight` backend stores memory in the Agent workspace. Selecting `none` stops the manager and preserves existing files. Saved changes apply to subsequent requests.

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

Try “Please remember I like oolong tea.” After the job completes, check `/reme search query=oolong`. If you switch to coffee, state that this corrects an earlier preference. The model uses existing facts to choose a key. Different keys can leave both versions in place. You can correct the Markdown directly. The next search updates the index. Earlier daily summaries still reflect their original dates.

## Retrieval and privacy

The `memory_search` tool is available by default. Optional automatic recall inserts up to two excerpts by default before the model handles a normal turn. The `memory_search_enabled` tool switch is independent of automatic recall. Search reads `MEMORY.md` and Markdown under the daily and digest directories. It returns paths, line numbers and excerpts within a combined 6,000-character limit. Skill directories are outside the default search roots. Automatic tags populate `memory_tags`, which you can also edit manually.

Local search uses SQLite FTS5 with individual and adjacent pairs of Chinese characters. Optional embedding services receive memory excerpts and queries. Rerankers receive queries and candidate excerpts. Use trusted services only. Keyword search remains available during outages. Console sessions share the Agent's memory. Built-in channel writes and retrieval are scoped by channel, user and session under `channels/<identifier>/`. These limits apply to memory operations. Workspace file tools have separate permissions. Use separate Agents for distinct trust boundaries.

Enter the embedding model, endpoint, key and dimensions in Console. Test before saving. OpenAI-compatible endpoints accept a base URL or a full `/embeddings` URL. Reranking uses `/rerank`. Service keys are encrypted in the secrets volume. Re-enter the key when changing endpoints. After changing models or dimensions, undo the pending change or rebuild the embedding index. Local search runs until the rebuild succeeds. If it fails, check the endpoint, key and dimensions before retrying.

## Scheduled maintenance

- Auto-Dream runs at 23:00 local time by default and summarizes that day's journal and updated facts. Use `/reme auto_dream` in Console to run it manually.
- Daily Paper is off by default. It reads Hugging Face Daily Papers or the configured mirror and writes summaries under `digest/daily_paper/`.
- Finance digests are off by default. This job requests CLS items for the configured time window from Google News RSS and summarizes matching topics under `digest/auto_fin/`. The feed does not supply full articles.

Check job status and storage usage in Console. Use `/reme help` for available commands. [Proactive interaction](./memory-evolving-and-proactive) runs separately.
