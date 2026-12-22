import {
  existsSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { resourceRoot } from "../config/resource-root.ts";
// Port of copy_workspace_md_files in agents/utils/setup_utils.py over
// the bundled md-files templates (byte-identical copies of
// src/qwenpaw/agents/md_files). Template dirs: en/zh are languages,
// local/qa are template overrides with per-language subdirs.
export const SUPPORTED_AGENT_LANGUAGES = new Set(["en", "zh"]);
const TEMPLATE_OVERRIDE_FILENAMES = new Set([
  "AGENTS.md",
  "BOOTSTRAP.md",
  "PROFILE.md",
  "SOUL.md",
]);
export const BUILTIN_QA_AGENT_ID = "QwenPaw_QA_Agent_0.2";
export function mdFilesRoot(): string {
  return join(resourceRoot(), "agents", "md-files");
}
function langFallbackOrder(language: string): string[] {
  const ordered: string[] = [];
  for (const opt of [language, "en", "zh"]) {
    if (!ordered.includes(opt)) ordered.push(opt);
  }
  return ordered;
}
function copyMdFilesFromLangDir(
  langDir: string,
  workspaceDir: string,
  skipExisting: boolean,
  exclude: Set<string> | null,
): string[] {
  const copied: string[] = [];
  if (!existsSync(langDir)) return copied;
  mkdirSync(workspaceDir, { recursive: true });
  for (const name of readdirSync(langDir)
    .filter((n) => n.endsWith(".md"))
    .sort()) {
    if (exclude?.has(name)) continue;
    const target = join(workspaceDir, name);
    if (skipExisting && existsSync(target)) continue;
    try {
      copyFileSync(join(langDir, name), target);
      copied.push(name);
    } catch (exc) {
      console.error("Failed to copy md file '" + name + "': " + String(exc));
    }
  }
  return copied;
}
function copyTemplateMdFiles(
  templateId: string,
  language: string,
  workspaceDir: string,
  onlyIfMissing: boolean,
): string[] {
  const templateRoot = join(mdFilesRoot(), templateId);
  if (!existsSync(templateRoot)) {
    console.warn("Workspace template directory not found: " + templateRoot);
    return [];
  }
  mkdirSync(workspaceDir, { recursive: true });
  const order = langFallbackOrder(language);
  const candidateNames: string[] = [];
  const seen = new Set<string>();
  for (const lang of order) {
    const langDir = join(templateRoot, lang);
    if (!existsSync(langDir)) continue;
    for (const name of readdirSync(langDir)
      .filter((n) => n.endsWith(".md"))
      .sort()) {
      if (seen.has(name)) continue;
      seen.add(name);
      candidateNames.push(name);
    }
  }
  const copied: string[] = [];
  for (const name of candidateNames) {
    const target = join(workspaceDir, name);
    if (onlyIfMissing && existsSync(target)) continue;
    let source: string | null = null;
    for (const lang of order) {
      const cand = join(templateRoot, lang, name);
      if (existsSync(cand)) {
        source = cand;
        break;
      }
    }
    if (!source) continue;
    try {
      copyFileSync(source, target);
      copied.push(name);
    } catch (exc) {
      console.error("Failed to copy md file '" + name + "': " + String(exc));
    }
  }
  try {
    const bootstrap = join(workspaceDir, "BOOTSTRAP.md");
    if (existsSync(bootstrap)) unlinkSync(bootstrap);
  } catch {
    void 0;
  }
  return copied;
}
export function workspaceMdTemplateId(
  templateId: string | null | undefined,
): string | null {
  if (templateId === "local" || templateId === "qa") return templateId;
  return null;
}
export function copyWorkspaceMdFiles(
  language: string,
  workspaceDir: string,
  opts: { mdTemplateId?: string | null; onlyIfMissing?: boolean } = {},
): string[] {
  const onlyIfMissing = opts.onlyIfMissing ?? true;
  const templateId = opts.mdTemplateId ?? null;
  mkdirSync(workspaceDir, { recursive: true });
  let langDir = join(mdFilesRoot(), language);
  if (!existsSync(langDir)) langDir = join(mdFilesRoot(), "en");
  const copied = copyMdFilesFromLangDir(
    langDir,
    workspaceDir,
    onlyIfMissing,
    templateId ? TEMPLATE_OVERRIDE_FILENAMES : null,
  );
  if (!templateId) return copied;
  copied.push(
    ...copyTemplateMdFiles(templateId, language, workspaceDir, onlyIfMissing),
  );
  return copied;
}

// Port of ensure_workspace_md_file: seed one mail md template into
// the workspace when missing; never overwrites; failures are logged.
export function ensureWorkspaceMdFile(
  workspaceDir: string,
  language: string,
  filename: string,
): void {
  try {
    if (filename !== "CONTACTS.md" && filename !== "MAIL_TRIAGE.md") {
      console.warn(
        `Unsupported workspace md template: ${filename.replace(/[\r\n]/g, "")}`,
      );
      return;
    }
    const target = join(workspaceDir, filename);
    if (existsSync(target)) return;
    const lang = SUPPORTED_AGENT_LANGUAGES.has(language) ? language : "en";
    let source = join(mdFilesRoot(), lang, filename);
    if (!existsSync(source)) source = join(mdFilesRoot(), "en", filename);
    if (!existsSync(source)) {
      console.warn(
        `${filename} template not found for language ${lang.replace(/[\r\n]/g, "")}`,
      );
      return;
    }
    mkdirSync(workspaceDir, { recursive: true });
    copyFileSync(source, target);
  } catch (exc) {
    console.error(
      `Failed to seed workspace md file '${filename}': ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}
