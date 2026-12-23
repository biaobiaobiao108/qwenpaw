import { preferencesCommand } from "./preferences.ts";
// Port of the conversation-command adapter and skill fallback in
// runtime/builtin_commands.py. Python loads AgentState from
// workspace.session; TS loads the transcript runtime snapshot
// through the catalog and writes it back with the resolved scroll
// block, mirroring _resolve_scroll_block.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Msg } from "../agentscope/message.ts";
import {
  CONVERSATION_COMMANDS,
  ConversationCommandHandler,
  SYSTEM_COMMAND_DESCRIPTIONS,
  msgFromDumpDict,
} from "../agents/command-handler.ts";
import type { ConversationDeps } from "../agents/conversation-deps.ts";
import type { MutableSessionState } from "../agents/reme-command.ts";
import {
  getWorkspaceSkillsDir,
  parseFrontmatter,
  readTextFileWithEncodingFallback,
} from "../agents/skill-system/store.ts";
import { resolveEffectiveSkills } from "../agents/skill-system/registry.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import type { HookContext } from "./hooks.ts";
import { isEphemeralRequest } from "./session-hooks.ts";
import type { CommandSpec, FallbackHandler } from "./slash-command-registry.ts";

export interface ConversationAdapterDeps {
  catalogFor(agentId: string, workspaceDir: string): TranscriptCatalog;
  buildDeps(args: {
    ctx: HookContext;
    agentId: string;
    workspaceDir: string;
    profile: Record<string, unknown>;
    sessionId: string;
    contextGeneration: number;
  }): ConversationDeps;
  loadProfile(agentId: string, workspaceDir: string): Record<string, unknown>;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function requestIdentity(ctx: HookContext): {
  sessionId: string;
  userId: string;
  channel: string;
} {
  const request = ctx.request as {
    user_id?: string;
    channel?: string;
  };
  return {
    sessionId: ctx.session_id,
    userId: request.user_id || ctx.session_id,
    channel: request.channel || "",
  };
}

function stateFromPayload(payload: JsonRecord): MutableSessionState {
  const inner = asRecord(payload["state"]);
  const rawContext = Array.isArray(inner["context"])
    ? inner["context"]
    : Array.isArray(payload["context"])
      ? payload["context"]
      : [];
  const context: Msg[] = [];
  for (const entry of rawContext) {
    const rec = asRecord(entry);
    if (typeof rec["role"] !== "string" || !Array.isArray(rec["content"])) {
      continue;
    }
    context.push(entry as Msg);
  }
  const summaryValue = inner["summary"] ?? payload["summary"];
  const middle = asRecord(inner["middle_context"] ?? payload["middle_context"]);
  return {
    context,
    summary: typeof summaryValue === "string" ? summaryValue : null,
    middleContext: { ...middle },
    scrollState: isRecord(payload["scroll"]) ? payload["scroll"] : null,
    sessionId: "",
  };
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveScrollBlock(args: {
  updated: JsonRecord | null;
  resetContext: boolean;
  existing: JsonRecord | null;
}): JsonRecord | null {
  if (args.updated !== null) return args.updated;
  if (args.resetContext) return null;
  return args.existing;
}

function makeConversationAdapter(
  name: string,
  helpText: string,
  deps: ConversationAdapterDeps,
): CommandSpec {
  return {
    name,
    category: "conversation",
    helpText,
    handler: async (ctx: HookContext, args: string): Promise<Msg | null> => {
      // /plan with arguments is not a command; it falls through.
      if (name === "plan" && args.trim() !== "") return null;
      const workspaceDir = ctx.workspace_dir ?? "";
      if (!workspaceDir) return null;
      const agentId = ctx.agent_id || "default";
      const catalog = deps.catalogFor(agentId, workspaceDir);
      const identity = requestIdentity(ctx);
      const ephemeral = isEphemeralRequest(ctx);
      let payload: JsonRecord = {};
      let generation = 0;
      if (!ephemeral) {
        const snapshot = catalog.readRuntimeState({
          session_id: identity.sessionId,
          user_id: identity.userId,
          channel: identity.channel,
        });
        if (snapshot !== null) {
          payload = snapshot.state;
          generation = snapshot.context_generation;
        }
      }
      const state = stateFromPayload(payload);
      state.sessionId = ctx.session_id;
      const modeState = payload["mode_state"];
      if (isRecord(modeState)) {
        ctx.mode_state = {
          ...(modeState as Record<string, Record<string, unknown>>),
        };
      }
      const profile = deps.loadProfile(agentId, workspaceDir);
      const profileDeps = deps.buildDeps({
        ctx,
        agentId,
        workspaceDir,
        profile,
        sessionId: ctx.session_id,
        contextGeneration: generation,
      });
      const agentName =
        typeof profile["name"] === "string" && profile["name"]
          ? (profile["name"] as string)
          : "QwenPaw";
      const handler = new ConversationCommandHandler({
        deps: profileDeps,
        state,
        agentName,
      });
      const fullQuery = args ? `/${name} ${args}` : `/${name}`;
      const result = await handler.handle(fullQuery);
      const requestContext = (ctx.request as { request_context?: unknown })
        .request_context;
      if (isRecord(requestContext)) {
        requestContext["conversation_command"] = name;
      }
      if (!ephemeral) {
        const scrollBlock = resolveScrollBlock({
          updated: handler.updatedScrollState,
          resetContext: result.resetContext,
          existing: state.scrollState,
        });
        const previousInner = asRecord(payload["state"]);
        const nextPayload: JsonRecord = {
          state: {
            ...previousInner,
            context: state.context,
            summary: state.summary,
            middle_context: state.middleContext,
          },
          mode_state: ctx.mode_state,
        };
        if (scrollBlock !== null) nextPayload["scroll"] = scrollBlock;
        catalog.writeRuntimeState({
          session_id: identity.sessionId,
          user_id: identity.userId,
          channel: identity.channel,
          state: nextPayload,
          reset_context: result.resetContext,
          context_generation: generation > 0 ? generation : null,
        });
      }
      void generation;
      return result.msg;
    },
  };
}

export function collectConversationCommandSpecs(
  deps: ConversationAdapterDeps,
): CommandSpec[] {
  return [
    preferencesCommand,
    ...[...CONVERSATION_COMMANDS]
      .sort()
      .map((name) =>
        makeConversationAdapter(
          name,
          SYSTEM_COMMAND_DESCRIPTIONS[name] ?? "",
          deps,
        ),
      ),
  ];
}

// Skill fallback ---------------------------------------------------

export function parseSkillQuery(query: string): [string, string] | null {
  const stripped = query.trim();
  if (!stripped.startsWith("/")) return null;
  const rest = stripped.slice(1);
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 0) return null;
    const name = rest.slice(1, close).trim().toLowerCase();
    const userInput = rest.slice(close + 1).trim();
    return name ? [name, userInput] : null;
  }
  const sep = rest.search(/\s/);
  const rawName = sep === -1 ? rest : rest.slice(0, sep);
  if (rawName === "") return null;
  const name = rawName.toLowerCase();
  const userInput = sep === -1 ? "" : rest.slice(sep + 1).trim();
  return name ? [name, userInput] : null;
}

export function buildSkillInjection(args: {
  originalText: string;
  displayName: string;
  description: string;
  skillDir: string;
  skillBody: string;
}): string {
  return (
    `${args.originalText}\n\n` +
    `<skill>\n` +
    `<name>${args.displayName}</name>\n` +
    `<description>${args.description}</description>\n` +
    `<dir>${args.skillDir}</dir>\n` +
    `<content>\n` +
    `This skill has already been loaded because the user invoked ` +
    `it directly above. Do not call the Skill tool to read it ` +
    `again. Follow the skill instructions to fulfill the user's ` +
    `request above. Relative paths inside the skill (e.g. ` +
    `\`scripts/\`) resolve against the directory above.\n\n` +
    `${args.skillBody.trim()}\n` +
    `</content>\n` +
    `</skill>`
  );
}

function blockText(block: unknown): string {
  if (typeof block === "object" && block !== null) {
    const rec = block as JsonRecord;
    return typeof rec["text"] === "string" ? rec["text"] : "";
  }
  return "";
}

function blockType(block: unknown): string {
  if (typeof block === "object" && block !== null) {
    const rec = block as JsonRecord;
    return typeof rec["type"] === "string" ? rec["type"] : "";
  }
  return "";
}

export function makeSkillFallbackHandler(): FallbackHandler {
  return async (rawText: string, ctx: HookContext): Promise<Msg | null> => {
    const workspaceDir = ctx.workspace_dir ?? "";
    if (!workspaceDir) return null;
    const parsed = parseSkillQuery(rawText);
    if (parsed === null) return null;
    const [skillName, userInput] = parsed;
    const request = ctx.request as { channel?: string };
    const channel = request.channel || "console";
    let effectiveSkills: string[];
    try {
      effectiveSkills = resolveEffectiveSkills(workspaceDir, channel);
    } catch {
      return null;
    }
    const skillsDir = getWorkspaceSkillsDir(workspaceDir);
    const skillDirName = effectiveSkills.find(
      (name) => name.toLowerCase() === skillName,
    );
    if (!skillDirName) return null;
    const skillDir = join(skillsDir, skillDirName);
    if (!existsSync(skillDir)) return null;
    const skillMd = join(skillDir, "SKILL.md");
    if (!existsSync(skillMd)) return null;
    const post = parseFrontmatter(readTextFileWithEncodingFallback(skillMd));
    const displayName =
      typeof post.metadata["name"] === "string"
        ? (post.metadata["name"] as string)
        : skillName;
    const description =
      typeof post.metadata["description"] === "string"
        ? (post.metadata["description"] as string)
        : "";
    if (!userInput) {
      const desc = description || "No description.";
      return {
        id: `msg-${Date.now()}`,
        role: "assistant",
        name: "assistant",
        content: [
          {
            type: "text",
            text:
              `**${skillName}**\n\n` +
              `- **command**: \`/${skillName} <input>\` to invoke\n` +
              `- **name**: ${displayName}\n` +
              `- **description**: ${desc}\n` +
              `- **path**: \`${skillDir}\``,
          },
        ],
        timestamp: new Date().toISOString(),
      };
    }
    const msgs = ctx.input_msgs as Msg[] | undefined;
    if (msgs && msgs.length > 0) {
      const last = msgs[msgs.length - 1]!;
      const content = last.content;
      if (Array.isArray(content)) {
        for (let i = 0; i < content.length; i++) {
          if (blockType(content[i]) === "text") {
            content[i] = {
              type: "text",
              text: buildSkillInjection({
                originalText: blockText(content[i]),
                displayName,
                description,
                skillDir,
                skillBody: post.content,
              }),
            };
            return null;
          }
        }
        content.unshift({
          type: "text",
          text: buildSkillInjection({
            originalText: "",
            displayName,
            description,
            skillDir,
            skillBody: post.content,
          }),
        });
      }
    }
    return null;
  };
}

export { msgFromDumpDict };
