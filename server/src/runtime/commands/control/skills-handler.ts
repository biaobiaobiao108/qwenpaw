// Port of runtime/commands/control/skills_handler.py.
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";
import {
  reconcileWorkspaceManifest,
  resolveEffectiveSkills,
} from "../../../agents/skill-system/registry.ts";
import type { JsonRecord } from "../../../agents/skill-system/store.ts";

export class SkillsCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/skills";
  override readonly description =
    "List chat-available skills and expose explicit skill commands";

  static truncateDescription(text: string, limit = 32): string {
    const normalized = text.split(/\s+/).filter(Boolean).join(" ");
    if (normalized.length <= limit) return normalized;
    return `${normalized.slice(0, limit - 3).trimEnd()}...`;
  }

  override async handle(context: ControlContext): Promise<string> {
    const workspaceDir = context.workspace.workspaceDir;
    if (workspaceDir === null || workspaceDir === undefined) {
      return "**Error**: Workspace not initialized.";
    }
    const channelId = context.channel?.channel ?? "";
    const manifest = reconcileWorkspaceManifest(workspaceDir);
    const skillsRaw = manifest["skills"];
    const skills: JsonRecord =
      skillsRaw !== null &&
      typeof skillsRaw === "object" &&
      !Array.isArray(skillsRaw)
        ? (skillsRaw as JsonRecord)
        : {};
    const lines: string[] = [];
    for (const folderName of resolveEffectiveSkills(workspaceDir, channelId)) {
      const entryRaw = skills[folderName];
      const entry: JsonRecord =
        entryRaw !== null &&
        typeof entryRaw === "object" &&
        !Array.isArray(entryRaw)
          ? (entryRaw as JsonRecord)
          : {};
      const metadataRaw = entry["metadata"];
      const metadata: JsonRecord =
        metadataRaw !== null &&
        typeof metadataRaw === "object" &&
        !Array.isArray(metadataRaw)
          ? (metadataRaw as JsonRecord)
          : {};
      const description =
        (typeof metadata["description"] === "string" && metadata["description"]
          ? metadata["description"]
          : null) ?? "No description.";
      lines.push(
        `**${folderName}**: ${SkillsCommandHandler.truncateDescription(String(description))}`,
      );
    }
    if (lines.length === 0) {
      return "No skills are currently available for this channel.";
    }
    lines.push(
      "\n---\n" +
        "*Use `/<skill_name>` for details, " +
        "`/<skill_name> <input>` to invoke. " +
        "`/[skill_name]` also works.*",
    );
    return lines.join("\n\n");
  }
}
