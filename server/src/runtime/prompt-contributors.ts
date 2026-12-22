// Port of runtime/prompt_contributors.py. Contributors read
// configuration from ctx.extras (plus workspace_dir/agent_id).
// Divergence: file reading goes through decodeTextBytes directly
// instead of the Python snapshot cache; output is identical.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeTextBytes } from "../agents/agent-md.ts";
import { buildScrollSystemPrompt } from "../agents/context/scroll/prompt.ts";
import { CODING_GUIDELINES } from "../modes/coding/prompt.ts";
import type { HookContext } from "./hooks.ts";
import { PromptManager, SyncPromptContributor } from "./prompt-manager.ts";
import { PROTECTED_EXECUTION_CONTRACT_PROMPT } from "./protected-prompt.ts";

export const DEFAULT_SYSTEM_PROMPT_FILES = [
  "AGENTS.md",
  "SOUL.md",
  "PROFILE.md",
] as const;

const HEARTBEAT_PATTERN = /<!-- heartbeat:start -->.*?<!-- heartbeat:end -->/gs;
const MEMORY_PATTERN = /<!-- memory:start -->.*?<!-- memory:end -->/gs;

export function readPromptFile(
  workspaceDir: string,
  filename: string,
): string | null {
  try {
    const workspaceRoot = resolve(workspaceDir);
    const path = resolve(join(workspaceRoot, filename));
    if (
      path === workspaceRoot ||
      !(path === workspaceRoot || path.startsWith(workspaceRoot + "/"))
    ) {
      console.warn(
        `Prompt file ${filename} resolves outside workspace, skipping`,
      );
      return null;
    }
    if (!existsSync(path) || !statSync(path).isFile()) return null;
    let content = decodeTextBytes(readFileSync(path)).trim();
    if (content.startsWith("---")) {
      const parts = content.split("---", 3);
      if (parts.length >= 3) content = (parts[2] as string).trim();
    }
    return content === "" ? null : content;
  } catch {
    console.warn(`Failed to read ${filename}, skipping`);
    return null;
  }
}

function extrasOf(ctx: HookContext): Record<string, unknown> {
  return ctx.extras ?? {};
}

function systemPromptFiles(ctx: HookContext): string[] {
  const agentConfig = extrasOf(ctx)["agent_config"] as
    Record<string, unknown> | null | undefined;
  if (agentConfig === null || agentConfig === undefined)
    return [...DEFAULT_SYSTEM_PROMPT_FILES];
  const files = agentConfig["system_prompt_files"];
  if (files === null || files === undefined)
    return [...DEFAULT_SYSTEM_PROMPT_FILES];
  return (files as unknown[]).map((f) => String(f));
}

function processHeartbeatSection(content: string, enabled: boolean): string {
  if (!content.includes("<!-- heartbeat:start -->")) return content;
  if (enabled) {
    return content
      .replaceAll("<!-- heartbeat:start -->", "")
      .replaceAll("<!-- heartbeat:end -->", "")
      .trim();
  }
  return content.replace(HEARTBEAT_PATTERN, "").trim();
}

interface MemoryManagerLike {
  getMemoryPrompt?: () => string;
}

function processMemorySection(
  content: string,
  memoryManager: MemoryManagerLike | null | undefined,
): string {
  if (content.includes("<!-- memory:start -->")) {
    content = content.replace(MEMORY_PATTERN, "").trim();
  }
  let memorySection = "";
  if (memoryManager && typeof memoryManager.getMemoryPrompt === "function") {
    memorySection = memoryManager.getMemoryPrompt();
  }
  if (content && memorySection) return `${content}\n\n${memorySection}`.trim();
  return (content || memorySection).trim();
}

function processAgentsMd(
  content: string,
  extras: Record<string, unknown>,
): string {
  const heartbeatEnabled = Boolean(extras["heartbeat_enabled"] ?? false);
  try {
    content = processHeartbeatSection(content, heartbeatEnabled);
  } catch (exc) {
    console.warn(
      `Failed to process heartbeat: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  const memoryManager = extras["memory_manager"] as
    MemoryManagerLike | undefined;
  try {
    content = processMemorySection(content, memoryManager);
  } catch (exc) {
    console.warn(
      `Failed to process memory section: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  return content;
}

export class ProtectedExecutionContractContributor extends SyncPromptContributor {
  readonly name = "protected_execution_contract";
  override priority = 5;
  contributeSync(_ctx: HookContext): string | null {
    void _ctx;
    return PROTECTED_EXECUTION_CONTRACT_PROMPT;
  }
}

export class AgentsMdContributor extends SyncPromptContributor {
  readonly name = "agents_md";
  override priority = 10;
  contributeSync(ctx: HookContext): string | null {
    const wd = ctx.workspace_dir;
    if (!wd) return null;
    const content = readPromptFile(wd, "AGENTS.md");
    if (!content) return null;
    const processed = processAgentsMd(content, extrasOf(ctx));
    if (!processed) return null;
    return `# AGENTS.md\n\n${processed}`;
  }
}

export class SoulMdContributor extends SyncPromptContributor {
  readonly name = "soul_md";
  override priority = 20;
  contributeSync(ctx: HookContext): string | null {
    const wd = ctx.workspace_dir;
    if (!wd) return null;
    const content = readPromptFile(wd, "SOUL.md");
    if (!content) return null;
    return `# SOUL.md\n\n${content}`;
  }
}

export class ProfileMdContributor extends SyncPromptContributor {
  readonly name = "profile_md";
  override priority = 30;
  contributeSync(ctx: HookContext): string | null {
    const wd = ctx.workspace_dir;
    if (!wd) return null;
    const content = readPromptFile(wd, "PROFILE.md");
    if (!content) return null;
    return `# PROFILE.md\n\n${content}`;
  }
}

export class WorkspacePromptFilesContributor extends SyncPromptContributor {
  readonly name = "workspace_prompt_files";
  override priority = 10;
  contributeSync(ctx: HookContext): string | null {
    const wd = ctx.workspace_dir;
    if (!wd) return null;
    const extras = extrasOf(ctx);
    const parts: string[] = [];
    for (const filename of systemPromptFiles(ctx)) {
      let content = readPromptFile(wd, filename);
      if (!content) continue;
      if (filename === "AGENTS.md") content = processAgentsMd(content, extras);
      if (!content) continue;
      parts.push(`# ${filename}\n\n${content}`);
    }
    return parts.length ? parts.join("\n\n") : null;
  }
}

export interface ModelInfoLike {
  supports_image?: boolean | null;
  supports_video?: boolean | null;
  supports_multimodal?: boolean | null;
  id?: string;
}

export function formatMultimodalHint(modelInfo: ModelInfoLike): string {
  if (modelInfo.supports_image || modelInfo.supports_video) return "";
  if (
    (modelInfo.supports_image === null ||
      modelInfo.supports_image === undefined) &&
    modelInfo.supports_multimodal !== false
  )
    return "";
  return (
    "You can only understand text content, so reading an image will not " +
    "provide information. Use snapshot() to read page text and " +
    "bounding_box() to obtain coordinates instead of relying on " +
    "screenshot(). Honestly tell the user when their input includes " +
    "multimodal information."
  );
}

export class MultimodalHintContributor extends SyncPromptContributor {
  readonly name = "multimodal_hint";
  override priority = 80;
  contributeSync(ctx: HookContext): string | null {
    const extras = extrasOf(ctx);
    const info = extras["active_model_info"] as ModelInfoLike | undefined;
    if (!info) return null;
    return formatMultimodalHint(info) || null;
  }
}

const DIRECTORY_CONTEXT_TEMPLATE = `### Directories

{project_dirs_block}
Agent workspace: {workspace_dir}

Relative file paths and shell commands resolve from the **primary
project directory** — \`read_file("src/main.py")\` and a bare \`pytest\`
both act on it, so you do not need to pass absolute paths or an
explicit \`cwd\` for ordinary work there.{extra_dirs_guidance}

The agent workspace holds internal QwenPaw state (config, memory,
sessions, skills). Do not read or write there unless the user asks.
`;

const EXTRA_DIRS_GUIDANCE = `
Other project directories are listed above. They are fully accessible,
but only by ABSOLUTE path — relative paths never resolve there. When
running shell commands in one, pass its path as the working directory.`;

const DIRECTORY_CONTEXT_MISSING_SUFFIX = `WARNING: the configured primary project directory does not currently
exist. Tell the user instead of writing files to a different location.
`;

export interface ProjectDirEntryLike {
  path: string;
  label?: string | null;
  exists?: boolean;
}

function formatProjectDirsBlock(
  entries: Array<[string, string | null | undefined, boolean]>,
): string {
  if (entries.length === 1) {
    const [path, label] = entries[0] as [
      string,
      string | null | undefined,
      boolean,
    ];
    const suffix = label ? ` — ${label}` : "";
    return `Project directory (primary): ${path}${suffix}`;
  }
  const lines = ["Project directories:"];
  entries.forEach(([path, label, missing], idx) => {
    const marker = idx === 0 ? " (primary)" : "";
    const note = label ? ` — ${label}` : "";
    const missingNote = missing ? " [MISSING]" : "";
    lines.push(`${idx + 1}. ${path}${marker}${note}${missingNote}`);
  });
  return lines.join("\n");
}

export class DirectoryContextContributor extends SyncPromptContributor {
  readonly name = "directory_context";
  override priority = 84;
  contributeSync(ctx: HookContext): string | null {
    // Python reads per-turn context vars; the TS runtime stamps the
    // resolved dirs into extras (project_dirs / project_dir / source).
    const extras = extrasOf(ctx);
    const workspaceDir = ctx.workspace_dir;
    const dirs =
      (extras["project_dirs"] as ProjectDirEntryLike[] | undefined) ?? [];
    let projectDir =
      (extras["project_dir"] as string | null | undefined) ??
      (dirs[0]?.path as string | undefined);
    if (!projectDir) {
      const agentConfig = extras["agent_config"] as
        Record<string, unknown> | null | undefined;
      const fallback = agentConfig?.["project_dir"];
      if (typeof fallback === "string" && fallback) projectDir = fallback;
    }
    if (!projectDir) projectDir = workspaceDir ?? undefined;
    if (!projectDir) return null;

    if (workspaceDir !== null && String(projectDir) === String(workspaceDir)) {
      return (
        "### Directories\n\n" +
        `Working directory: ${projectDir}\n\n` +
        "Relative file paths and shell commands resolve from " +
        "here. This directory also holds internal QwenPaw state " +
        "(config, memory, sessions, skills); leave those files " +
        "alone unless the user asks about them.\n"
      );
    }

    let entries: Array<[string, string | null | undefined, boolean]> = dirs.map(
      (e) => [String(e.path), e.label ?? null, !e.exists],
    );
    if (!entries.length) entries = [[String(projectDir), null, false]];
    const block = DIRECTORY_CONTEXT_TEMPLATE.replace(
      "{project_dirs_block}",
      formatProjectDirsBlock(entries),
    )
      .replace("{workspace_dir}", workspaceDir ?? "(unknown)")
      .replace(
        "{extra_dirs_guidance}",
        entries.length > 1 ? EXTRA_DIRS_GUIDANCE : "",
      );
    const source = extras["project_dir_source"] as string | undefined;
    let isDir: boolean;
    try {
      isDir = statSync(String(projectDir)).isDirectory();
    } catch {
      isDir = false;
    }
    if (source !== "workspace_fallback" && !isDir) {
      return `${block}\n${DIRECTORY_CONTEXT_MISSING_SUFFIX}`;
    }
    return block;
  }
}

export class CodingModeContributor extends SyncPromptContributor {
  readonly name = "coding_mode";
  override priority = 85;
  contributeSync(ctx: HookContext): string | null {
    const agentConfig = extrasOf(ctx)["agent_config"] as
      Record<string, unknown> | null | undefined;
    if (!agentConfig) return null;
    const cm = agentConfig["coding_mode"] as
      Record<string, unknown> | null | undefined;
    if (!cm || !cm["enabled"]) return null;
    return CODING_GUIDELINES;
  }
}

export class ScrollContextContributor extends SyncPromptContributor {
  readonly name = "scroll_context";
  override priority = 86;
  contributeSync(ctx: HookContext): string | null {
    const agentConfig = extrasOf(ctx)["agent_config"] as
      Record<string, unknown> | null | undefined;
    if (!agentConfig) return null;
    let strategy: unknown;
    try {
      const running = agentConfig["running"] as
        Record<string, unknown> | undefined;
      const light = running?.["light_context_config"] as
        Record<string, unknown> | undefined;
      strategy = light?.["strategy"];
    } catch {
      return null;
    }
    if (strategy !== "scroll") return null;
    const language = String(agentConfig["language"] ?? "en");
    return buildScrollSystemPrompt(language);
  }
}

export class EnvContextContributor extends SyncPromptContributor {
  readonly name = "env_context";
  override priority = 90;
  contributeSync(ctx: HookContext): string | null {
    const v = extrasOf(ctx)["env_context"];
    return typeof v === "string" && v ? v : null;
  }
}

export class DriverPolicyHintContributor extends SyncPromptContributor {
  readonly name = "driver_policy_hint";
  override priority = 88;
  contributeSync(ctx: HookContext): string | null {
    const hints = (extrasOf(ctx)["driver_prompt_hints"] as unknown[]) ?? [];
    const rendered = hints.filter(Boolean).map(String).join("\n\n");
    return rendered || null;
  }
}

export interface PreloadedSkillLike {
  name: string;
  description: string;
  dir: string;
  markdown: string;
}

export class PreloadedSkillsContributor extends SyncPromptContributor {
  readonly name = "preloaded_skills";
  override priority = 95;
  contributeSync(ctx: HookContext): string | null {
    const skills =
      (extrasOf(ctx)["preloaded_skills"] as PreloadedSkillLike[] | undefined) ??
      [];
    if (!skills.length) return null;
    const parts: string[] = [
      "<preloaded-skills>",
      "The following Skills are already loaded. Follow their instructions directly when relevant, and do not load them again with the Skill Viewer.",
    ];
    for (const skill of skills) {
      parts.push(
        "",
        "<skill>",
        `<name>${skill.name}</name>`,
        `<description>${skill.description}</description>`,
        `<dir>${skill.dir}</dir>`,
        "",
        skill.markdown,
        "</skill>",
      );
    }
    parts.push("</preloaded-skills>");
    return parts.join("\n");
  }
}

export function buildDefaultPromptManager(): PromptManager {
  const pm = new PromptManager();
  for (const contributor of [
    new ProtectedExecutionContractContributor(),
    new WorkspacePromptFilesContributor(),
    new MultimodalHintContributor(),
    new DirectoryContextContributor(),
    new CodingModeContributor(),
    new ScrollContextContributor(),
    new DriverPolicyHintContributor(),
    new EnvContextContributor(),
    new PreloadedSkillsContributor(),
  ])
    pm.register(contributor);
  return pm;
}
