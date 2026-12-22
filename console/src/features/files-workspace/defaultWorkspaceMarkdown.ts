export const DEFAULT_WORKSPACE_MARKDOWN_FILENAMES = [
  "AGENTS.md",
  "MEMORY.md",
  "HEARTBEAT.md",
] as const;

const defaultWorkspaceMarkdownFilenames = new Set<string>(
  DEFAULT_WORKSPACE_MARKDOWN_FILENAMES,
);

export function isDefaultWorkspaceMarkdown(filename: string): boolean {
  return defaultWorkspaceMarkdownFilenames.has(filename);
}
