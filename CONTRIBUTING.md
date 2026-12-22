# Contributing to QwenPaw

QwenPaw is a personal AI assistant that runs in your own environment (container deployment is the production form) and connects to chat channels, scheduled tasks, and Skills. [Repository](https://github.com/agentscope-ai/QwenPaw) · [Docs](https://qwenpaw.agentscope.io/) · [License: Apache 2.0](LICENSE)

## Before starting

- Check [open issues](https://github.com/agentscope-ai/QwenPaw/issues) and roadmap labels. Comment on an open issue before working on it; open a new issue for proposals without one.
- Discuss large or design-sensitive changes in an issue first. Do not open very large PRs without prior discussion.
- Do not break existing APIs without a clear migration note. Do not add heavy core dependencies without discussion.

## Commits and PR titles

Use Conventional Commits: `<type>(<scope>): <subject>`, scope lowercase `[a-z0-9_-]+`. Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `build`, `revert`. PR titles follow the same format.

```bash
feat(channels): add Telegram channel support
fix(skills): correct SKILL.md front matter parsing
```

## Local gate

```bash
bun install                       # root workspace: server, console, packages
bun run check                     # type check (bun check)
bun run lint                      # lint (warnings allowed, no errors)
bun run fmt:check                 # format check (bun fmt)
bun run test:server               # server tests
bun run --cwd console test        # console tests
```

Format with `bun fmt --write <files>` (console: `bun run --cwd console format`). If formatting modifies files, commit the changes and rerun until clean. Update the bilingual docs in `docs/` (`*.en.md` and `*.zh.md` as a pair) when user-facing behavior changes.

## Adding a model provider

1. Required: natively compatible with the OpenAI `chat.completions` API or the Anthropic `messages` API. Otherwise open an issue first.
2. Recommended: support `/model/list` discovery.
3. Implement the provider under `server/src/providers/` (see `provider-catalog.ts` presets and `ProviderManager`), include at least one tested model with a connection test, and add capability tags (image/video support) where applicable.
4. Add the provider to `docs/models.en.md` and `docs/models.zh.md`.

## Adding a built-in channel

- Built-in channels run in-process: `telegram`, `discord`, `feishu`, `qq`, `wechat` (see `BUILTIN_CHANNEL_KEYS` in `server/src/channels/registry.ts`). Implement under `server/src/channels/builtin/<key>/` against the unified contract: native payload → `content_parts` → `AgentRequest` → channel send path.
- Register the key in `BUILTIN_CHANNEL_KEYS` and the channel catalog so it appears in the Console. The contract is enforced by `server/src/channels/channels.test.ts` (`bun run test:server`). Document auth/webhooks in `docs/channels.en.md` / `docs/channels.zh.md`.
- The plugin system was removed with the self-hosted slim-down; do not register channels or providers through plugins, and do not reintroduce plugin/hub/market code paths.

## Adding a base skill

- A skill is a directory under `server/src/agents/skills/<name>-en/` and `<name>-zh/` (both required; file sets must match and `scripts/` must be byte-identical, enforced by `server/src/agents/skills-parity.test.ts`). `SKILL.md` needs YAML front matter with at least `name` and `description`; `references/` and `scripts/` are optional. No extra registration is needed.
- The app merges built-in skills with the workspace's `customized_skills` into `active_skills`.
- Write the `description` so the model can trigger correctly: state when to use it, list trigger keywords, and bound the scope. Prefer "Use this skill when user asks to read or summarize local text files. PDFs and Office documents are out of scope." over "Read files."
- Target broadly useful skills (productivity, documents, communication, automation). Keep niche or personal workflows as custom skills. Add a row to the Skills tables in `docs/skills.en.md` / `docs/skills.zh.md`.

## Platform support

Windows, Linux, and macOS are supported. Platform fixes (paths, line endings, shell commands, per-OS dependencies) must not break other platforms; use runtime checks or optional dependencies. Test on the affected OS and say so in the PR.

## Do and don't

- Do: small focused changes, tests for changed behavior, bilingual docs for user-facing changes, spec-compliant titles.
- Don't: mix unrelated changes in one PR, ignore CI, or refactor beyond the diff without discussion.

## Getting help

[Discussions](https://github.com/agentscope-ai/QwenPaw/discussions) · [Issues](https://github.com/agentscope-ai/QwenPaw/issues) · Community links in [README](README.md).
