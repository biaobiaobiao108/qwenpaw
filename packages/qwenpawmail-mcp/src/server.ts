// MCP stdio server layer: registers 22 tools over the MailClient core.
// Hand-rolled JSON-RPC (initialize/ping/tools/list/tools/call) matching
// the FastMCP wire shape this package previously served: success returns
// content text JSON plus structuredContent; errors return isError=true
// with the actionable message as text.
import { createInterface } from "node:readline";
import { loadConfig, type MailConfig } from "./config.ts";
import {
  CapabilityError,
  ConfigError,
  MailError,
  RegistrationError,
} from "./errors.ts";
import { MailClient, type Envelope } from "./mail-client.ts";
import { PROVIDERS, REGISTRATION_SUPPORTED_TYPES } from "./providers.ts";
import {
  buildRegistrationGuide,
  generateAlternatives,
  generateRandomUsername,
  validateUsername,
} from "./registration.ts";
import {
  ThreadStore,
  computeMailboxStats,
  detectSpecialFolders,
  resolveStateDir,
} from "./thread-store.ts";

export const SERVER_INSTRUCTIONS =
  "MCP server for NetEase 163/126/yeah.net and QQ mailboxes over " +
  "IMAP/SMTP. If you do not yet have an account, call " +
  "create_mailbox for registration guidance. Otherwise use " +
  "check_auth first to verify credentials. If credentials " +
  "are not yet configured, ask the user for their email " +
  "address and 16-char authorization code, then call " +
  "set_credentials. UIDs are per-folder; refresh them " +
  "with list_messages before acting on a message.";

/** Leniently normalize LLM-provided input into a list of strings. */
export function coerceStrList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter((v) => v.length > 0);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    if (text.startsWith("[") && text.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed)) {
          return parsed
            .map((v) => String(v).trim())
            .filter((v) => v.length > 0);
        }
      } catch {
        // Fall through to comma splitting.
      }
    }
    if (text.includes(",") || text.includes("，")) {
      return text
        .replace(/，/g, ",")
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
    }
    return [text];
  }
  return [String(value)];
}

/** Coerce to a bounded integer; defaults on None/empty, throws otherwise. */
export function coerceInt(
  value: unknown,
  defaultValue: number,
  lo = 1,
  hi = 100,
): number {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === "string") {
    if (!value.trim()) return defaultValue;
    value = value.trim();
  }
  const num = typeof value === "number" ? value : Number(value);
  if (
    !Number.isFinite(num) ||
    (typeof value === "string" && !/^-?\d+$/.test(value))
  ) {
    throw new MailError(`Invalid integer value: ${JSON.stringify(value)}`);
  }
  const result = Math.trunc(num);
  return Math.max(lo, Math.min(result, hi));
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function ann(
  title: string,
  opts: {
    readOnly?: boolean;
    destructive?: boolean;
    idempotent?: boolean;
  } = {},
): Record<string, unknown> {
  return {
    title,
    readOnlyHint: opts.readOnly ?? false,
    destructiveHint: opts.destructive ?? false,
    idempotentHint: opts.idempotent ?? false,
    openWorldHint: true,
  };
}

const str = { type: "string" } as const;
const intOrStr = {
  anyOf: [{ type: "integer" }, { type: "string" }],
} as const;
const strOrList = {
  anyOf: [{ type: "array", items: { type: "string" } }, { type: "string" }],
} as const;

function schema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

export interface MailMcpServerDeps {
  config?: MailConfig | null;
  clientFactory?: (config: MailConfig) => MailClient;
}

export class MailMcpServer {
  private client: MailClient | null = null;
  private config: MailConfig | null;
  private configSource: string;
  private store: ThreadStore | null = null;
  private storeQueue: Promise<unknown> = Promise.resolve();
  private readonly clientFactory: (config: MailConfig) => MailClient;
  readonly tools: ToolDef[];

  constructor(deps: MailMcpServerDeps = {}) {
    this.config = deps.config ?? null;
    this.configSource = deps.config ? "env" : "none";
    this.clientFactory = deps.clientFactory ?? ((cfg) => new MailClient(cfg));
    this.tools = this.buildTools();
  }

  private getClient(): MailClient {
    if (this.client === null) {
      let cfg = this.config;
      if (cfg === null) {
        try {
          cfg = loadConfig();
        } catch (exc) {
          if (exc instanceof ConfigError) {
            throw new ConfigError(
              `${exc.message}\n\nCredentials are not configured. Ask the user ` +
                "for their email address (for example, xxx@163.com or " +
                "xxx@qq.com) and the provider-specific mailbox " +
                "credential, then call set_credentials.",
            );
          }
          throw exc;
        }
        this.config = cfg;
        this.configSource = "env";
      }
      this.client = this.clientFactory(cfg);
    }
    return this.client;
  }

  private getStore(): ThreadStore {
    if (this.store === null) {
      this.getClient();
      const email = this.config?.email ?? null;
      const stateDir = resolveStateDir(email);
      this.store = email
        ? ThreadStore.forEmail(stateDir, email)
        : new ThreadStore(stateDir);
    }
    return this.store;
  }

  private runStoreOperation<T>(
    operation: () => Promise<T>,
    persistentTransaction = false,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (!persistentTransaction) return operation();
      const store = this.getStore();
      return store.processTransaction(operation);
    };
    const queued = this.storeQueue.then(run, run);
    this.storeQueue = queued.catch(() => undefined);
    return queued;
  }

  private strArg(args: Record<string, unknown>, key: string): string {
    const value = args[key];
    if (typeof value !== "string") {
      throw new MailError(`Argument '${key}' must be a string.`);
    }
    return value;
  }

  private optStrArg(
    args: Record<string, unknown>,
    key: string,
  ): string | undefined {
    const value = args[key];
    if (value === null || value === undefined) return undefined;
    if (typeof value !== "string") {
      throw new MailError(`Argument '${key}' must be a string.`);
    }
    return value;
  }

  private buildTools(): ToolDef[] {
    const tools: ToolDef[] = [];
    const add = (def: ToolDef) => tools.push(def);

    add({
      name: "list_folders",
      description:
        "List all mailbox folders. Chinese folder names are decoded from IMAP modified UTF-7.",
      inputSchema: schema({}),
      annotations: ann("List Folders", { readOnly: true, idempotent: true }),
      handler: async () => ({
        folders: await this.getClient().listFolders(),
      }),
    });

    add({
      name: "list_messages",
      description:
        "List messages in a folder, newest first, envelope metadata only (no bodies). Args: folder (default 'INBOX'), limit (1-100, default 20), offset (0-based pagination).",
      inputSchema: schema({
        folder: { ...str, default: "INBOX" },
        limit: { ...intOrStr, default: 20 },
        offset: { ...intOrStr, default: 0 },
      }),
      annotations: ann("List Messages", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.getClient().listMessages(
          this.optStrArg(args, "folder") ?? "INBOX",
          coerceInt(args.limit, 20),
          coerceInt(args.offset, 0, 0, 10000),
        ),
    });

    add({
      name: "get_message",
      description:
        "Fetch one message by UID: text/html bodies plus attachment metadata (not attachment content). Args: folder, uid from list_messages or search_messages.",
      inputSchema: schema({ folder: str, uid: str }, ["folder", "uid"]),
      annotations: ann("Get Message", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.getClient().getMessage(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
        ),
    });

    add({
      name: "get_attachment",
      description:
        "Download one attachment by filename or zero-based index. save_path resolves inside the agent workspace (relative paths) or must fall inside it (absolute); trailing '/' marks a directory. Without save_path, content returns base64-encoded.",
      inputSchema: schema(
        { folder: str, uid: str, attachment: str, save_path: { ...str } },
        ["folder", "uid", "attachment"],
      ),
      annotations: ann("Get Attachment", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.getClient().getAttachment(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
          this.strArg(args, "attachment"),
          this.optStrArg(args, "save_path"),
        ),
    });

    add({
      name: "search_messages",
      description:
        "Search messages in a folder by keyword, sender and/or date range (YYYY-MM-DD). limit default 20.",
      inputSchema: schema({
        folder: { ...str, default: "INBOX" },
        keyword: { ...str },
        from_address: { ...str },
        since: { ...str },
        before: { ...str },
        limit: { ...intOrStr, default: 20 },
      }),
      annotations: ann("Search Messages", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.getClient().searchMessages({
          folder: this.optStrArg(args, "folder") ?? "INBOX",
          keyword: this.optStrArg(args, "keyword") ?? null,
          fromAddress: this.optStrArg(args, "from_address") ?? null,
          since: this.optStrArg(args, "since") ?? null,
          before: this.optStrArg(args, "before") ?? null,
          limit: coerceInt(args.limit, 20),
        }),
    });

    add({
      name: "send_message",
      description:
        "Send a plain-text email. Args: to (array or comma-separated string), subject, body, optional cc/bcc.",
      inputSchema: schema(
        {
          to: strOrList,
          subject: str,
          body: str,
          cc: strOrList,
          bcc: strOrList,
        },
        ["to", "subject", "body"],
      ),
      annotations: ann("Send Message"),
      handler: async (args) =>
        this.getClient().sendMessage({
          to: coerceStrList(args.to),
          subject: this.strArg(args, "subject"),
          body: this.strArg(args, "body"),
          cc: coerceStrList(args.cc),
          bcc: coerceStrList(args.bcc),
        }),
    });

    add({
      name: "reply_message",
      description:
        "Reply to a message. Sets In-Reply-To/References headers and the 'Re:' subject prefix. Args: folder, uid, body.",
      inputSchema: schema({ folder: str, uid: str, body: str }, [
        "folder",
        "uid",
        "body",
      ]),
      annotations: ann("Reply to Message"),
      handler: async (args) =>
        this.getClient().replyMessage(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
          this.strArg(args, "body"),
        ),
    });

    add({
      name: "forward_message",
      description:
        "Forward a message (attached as message/rfc822) with a 'Fwd:' subject prefix. Args: folder, uid, to, optional body note.",
      inputSchema: schema(
        { folder: str, uid: str, to: strOrList, body: { ...str, default: "" } },
        ["folder", "uid", "to"],
      ),
      annotations: ann("Forward Message"),
      handler: async (args) =>
        this.getClient().forwardMessage(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
          coerceStrList(args.to),
          this.optStrArg(args, "body") ?? "",
        ),
    });

    add({
      name: "mark_messages",
      description:
        "Mark messages as read/unread or flag/unflag (star) them. Args: folder, uids, mark one of 'read', 'unread', 'flagged', 'unflagged'.",
      inputSchema: schema({ folder: str, uids: strOrList, mark: str }, [
        "folder",
        "uids",
        "mark",
      ]),
      annotations: ann("Mark Messages", { idempotent: true }),
      handler: async (args) =>
        this.getClient().markMessages(
          this.strArg(args, "folder"),
          coerceStrList(args.uids),
          this.strArg(args, "mark"),
        ),
    });

    add({
      name: "move_message",
      description:
        "Move a message to another folder. Args: folder, uid, target_folder.",
      inputSchema: schema({ folder: str, uid: str, target_folder: str }, [
        "folder",
        "uid",
        "target_folder",
      ]),
      annotations: ann("Move Message"),
      handler: async (args) =>
        this.getClient().moveMessage(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
          this.strArg(args, "target_folder"),
        ),
    });

    add({
      name: "delete_message",
      description:
        "Mark a message \\Deleted and UID-expunge it when supported. Cleanup is always scoped to the requested UID; global EXPUNGE is never used.",
      inputSchema: schema({ folder: str, uid: str }, ["folder", "uid"]),
      annotations: ann("Delete Message", { destructive: true }),
      handler: async (args) =>
        this.getClient().deleteMessage(
          this.strArg(args, "folder"),
          this.strArg(args, "uid"),
        ),
    });

    add({
      name: "create_folder",
      description:
        "Create a new mailbox folder. Chinese names are encoded to IMAP modified UTF-7. Args: name.",
      inputSchema: schema({ name: str }, ["name"]),
      annotations: ann("Create Folder", { idempotent: true }),
      handler: async (args) =>
        this.getClient().createFolder(this.strArg(args, "name")),
    });

    add({
      name: "check_auth",
      description:
        "Diagnose credentials: performs a fresh IMAP login (with the RFC 2971 ID command) and SMTP login.",
      inputSchema: schema({}),
      annotations: ann("Check Authentication", {
        readOnly: true,
        idempotent: true,
      }),
      handler: async () => this.getClient().checkAuth(),
    });

    add({
      name: "create_mailbox",
      description:
        "Guide registration for a new mailbox account: validate username format, generate a random username if not specified, and return a direct link to the registration page with step-by-step instructions. Registration must be completed manually by the user in a browser (requires SMS verification). Args: domain (163.com/126.com/yeah.net/qq.com/foxmail.com), optional username.",
      inputSchema: schema({ domain: str, username: { ...str } }, ["domain"]),
      annotations: ann("Create Mailbox", { readOnly: true, idempotent: true }),
      handler: async (args) => {
        const domain = this.strArg(args, "domain").toLowerCase();
        const provider = PROVIDERS[domain];
        if (!provider) {
          throw new RegistrationError(
            `Unsupported domain: ${domain}. Supported domains are 163.com/126.com/yeah.net/qq.com/foxmail.com`,
          );
        }
        if (!REGISTRATION_SUPPORTED_TYPES.has(provider.providerType)) {
          throw new RegistrationError(
            `The ${domain} domain supports sending and receiving mail, but create_mailbox cannot guide its registration. Register on the provider's website, enable IMAP/SMTP, and then use set_credentials.`,
          );
        }
        const username =
          this.optStrArg(args, "username") ?? generateRandomUsername(domain);
        const { valid, errors } = validateUsername(username, domain);
        const alternatives = generateAlternatives(username, 3, domain);
        const guide = buildRegistrationGuide(username, domain, provider);
        return {
          username,
          domain,
          username_format_valid: valid,
          format_errors: errors,
          alternatives,
          username_taken_guidance:
            `If the registration page says ${username} is taken, call ` +
            "create_mailbox again with username set to one of the names " +
            "in alternatives, or try an alternative directly on the " +
            "registration page.",
          manual_actions_required: [
            "phone_number",
            "sms_verification_code",
            "authorization_code",
          ],
          can_be_automated: false,
          ...guide,
        };
      },
    });

    add({
      name: "set_credentials",
      description:
        "Set or update mailbox credentials at runtime. Call this when the user provides an email address and auth code during the conversation. 163.com/126.com/yeah.net/qq.com/foxmail.com are auto-routed; other domains require both imap_host and smtp_host. After success, call check_auth.",
      inputSchema: schema(
        {
          email: str,
          auth_code: str,
          imap_host: { ...str },
          smtp_host: { ...str },
        },
        ["email", "auth_code"],
      ),
      annotations: ann("Set Credentials"),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const email = this.strArg(args, "email");
          const authCode = this.strArg(args, "auth_code");
          const env: Record<string, string> = {
            QWENPAWMAIL_EMAIL: email,
            QWENPAWMAIL_AUTH_CODE: authCode,
          };
          const imapHost = this.optStrArg(args, "imap_host");
          const smtpHost = this.optStrArg(args, "smtp_host");
          if (imapHost) env.QWENPAWMAIL_IMAP_HOST = imapHost;
          if (smtpHost) env.QWENPAWMAIL_SMTP_HOST = smtpHost;
          const cfg = loadConfig(env);
          this.config = cfg;
          this.client = null;
          this.configSource = "runtime";
          const stateDir = resolveStateDir(cfg.email);
          this.store = ThreadStore.forEmail(stateDir, cfg.email);
          return {
            configured: true,
            email: cfg.email,
            imap_host: cfg.imapHost,
            imap_port: cfg.imapPort,
            smtp_host: cfg.smtpHost,
            smtp_port: cfg.smtpPort,
            next_action:
              "Call check_auth to verify that the credentials can log " +
              "in to both IMAP and SMTP.",
          };
        }),
    });

    add({
      name: "clear_credentials",
      description:
        "Clear runtime credentials. Mail tools will fall back to environment variables (if set), or set_credentials must be called again.",
      inputSchema: schema({}),
      annotations: ann("Clear Credentials", { idempotent: true }),
      handler: async () =>
        this.runStoreOperation(async () => {
          this.config = null;
          this.client = null;
          this.configSource = "none";
          this.store = null;
          return {
            cleared: true,
            note:
              "Runtime credentials were cleared. The next mail tool " +
              "call will fall back to environment variables if they " +
              "are set; otherwise, call set_credentials again.",
          };
        }),
    });

    add({
      name: "list_threads",
      description:
        "List conversation threads (newest activity first) after an incremental sync. Threads group messages from INBOX and the sent folder by References/In-Reply-To chain. Labels include system labels (inbox/sent/spam/trash) and custom labels. Args: labels, sender, recipient, subject, before, after, limit, offset.",
      inputSchema: schema({
        labels: strOrList,
        sender: { ...str },
        recipient: { ...str },
        subject: { ...str },
        before: { ...str },
        after: { ...str },
        limit: { ...intOrStr, default: 20 },
        offset: { ...intOrStr, default: 0 },
      }),
      annotations: ann("List Threads", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const store = this.getStore();
          await store.sync(this.getClient());
          return store.listThreads({
            labels: coerceStrList(args.labels),
            sender: this.optStrArg(args, "sender") ?? null,
            recipient: this.optStrArg(args, "recipient") ?? null,
            subject: this.optStrArg(args, "subject") ?? null,
            before: this.optStrArg(args, "before") ?? null,
            after: this.optStrArg(args, "after") ?? null,
            limit: coerceInt(args.limit, 20),
            offset: coerceInt(args.offset, 0, 0, 10000),
          });
        }, true),
    });

    add({
      name: "search_threads",
      description:
        "Search INBOX and the sent folder by keyword and return matching threads, ranked by hit count then recency. Spam and trash folders are excluded. Args: keyword, limit.",
      inputSchema: schema(
        { keyword: str, limit: { ...intOrStr, default: 20 } },
        ["keyword"],
      ),
      annotations: ann("Search Threads", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const keyword = this.strArg(args, "keyword");
          const limit = coerceInt(args.limit, 20);
          const client = this.getClient();
          const store = this.getStore();
          const syncInfo = await store.sync(client);
          const sentFolders = (syncInfo.sent_folders as string[]) ?? [];
          const folders = ["INBOX", ...sentFolders];
          const hits = new Map<string, number>();
          for (const folder of folders) {
            let result: Record<string, unknown>;
            try {
              result = await client.searchMessages({
                folder,
                keyword,
                limit: 100,
              });
            } catch (exc) {
              if (exc instanceof CapabilityError) {
                const local = store.listThreads({ subject: keyword, limit });
                return {
                  keyword,
                  threads: local.threads,
                  total: local.total,
                  note:
                    "The provider does not support IMAP full-text " +
                    "search. Results use local thread subject " +
                    "matching and cover only synchronized message " +
                    "headers.",
                };
              }
              throw exc;
            }
            const messages =
              (result.messages as Record<string, unknown>[]) ?? [];
            for (const message of messages) {
              const uid = String(message.uid);
              let tid = store.threadForUid(folder, uid);
              if (tid === null && message.message_id) {
                tid = store.threadForMessageId(String(message.message_id));
              }
              if (tid !== null) hits.set(tid, (hits.get(tid) ?? 0) + 1);
            }
          }
          const summaries = [...hits.entries()].map(([tid, count]) => ({
            ...store.threadSummary(tid),
            hits: count,
          }));
          summaries.sort(
            (a, b) =>
              b.hits - a.hits ||
              ((b.latest_timestamp as number) ?? 0) -
                ((a.latest_timestamp as number) ?? 0),
          );
          const threads = summaries.slice(0, limit).map((summary) => {
            const rest = { ...summary } as unknown as Record<string, unknown>;
            delete rest.latest_timestamp;
            return rest;
          });
          return { keyword, threads, total: summaries.length };
        }, true),
    });

    add({
      name: "get_thread",
      description:
        "Get all messages of a thread as envelopes, oldest first. Envelopes carry folder + uid; call get_message(folder, uid) to read a body. Args: thread_id.",
      inputSchema: schema({ thread_id: str }, ["thread_id"]),
      annotations: ann("Get Thread", { readOnly: true, idempotent: true }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const result = this.getStore().getThread(
            this.strArg(args, "thread_id"),
          );
          result.hint =
            "Envelopes only. Use get_message(folder, uid) to fetch the body of any message in this thread.";
          return result;
        }, true),
    });

    add({
      name: "update_thread",
      description:
        "Add/remove custom labels on a thread. System labels (inbox/sent/spam/trash) cannot be modified. Args: thread_id, add_labels, remove_labels.",
      inputSchema: schema(
        { thread_id: str, add_labels: strOrList, remove_labels: strOrList },
        ["thread_id"],
      ),
      annotations: ann("Update Thread", { idempotent: true }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const threadId = this.strArg(args, "thread_id");
          const store = this.getStore();
          const custom = store.updateLabels(threadId, {
            add: coerceStrList(args.add_labels),
            remove: coerceStrList(args.remove_labels),
          });
          return {
            thread_id: threadId,
            custom_labels: custom,
            labels: store.threadSummary(threadId).labels,
          };
        }, true),
    });

    add({
      name: "delete_thread",
      description:
        "Move every message of a thread into the trash folder. If only some moves succeed, failed messages remain indexed and partial is true. Args: thread_id.",
      inputSchema: schema({ thread_id: str }, ["thread_id"]),
      annotations: ann("Delete Thread", { destructive: true }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const threadId = this.strArg(args, "thread_id");
          const client = this.getClient();
          const store = this.getStore();
          const messages = store.threadMessages(threadId);
          const special = detectSpecialFolders(await client.listFolders());
          const trash = special.trash;
          if (!trash) {
            throw new MailError(
              "No trash folder was found among the provider's known " +
                "trash folder names. Use list_folders to inspect the " +
                "available folders.",
            );
          }
          const moved: { folder: string; uid: string }[] = [];
          const errors: { folder: string; uid: string; error: string }[] = [];
          for (const message of messages) {
            if (message.folder === trash) continue;
            try {
              await client.moveMessage(message.folder, message.uid, trash);
              moved.push({ folder: message.folder, uid: message.uid });
            } catch (exc) {
              errors.push({
                folder: message.folder,
                uid: message.uid,
                error: exc instanceof Error ? exc.message : String(exc),
              });
            }
          }
          if (messages.length > 0 && moved.length === 0 && errors.length > 0) {
            throw new MailError(
              `delete_thread failed: All ${errors.length} messages failed to move to the trash folder. First error: ${(errors[0] as { error: string }).error}\n` +
                "Try deleting the messages individually with delete_message or move them manually in webmail.",
            );
          }
          if (errors.length > 0) {
            store.removeMessages(threadId, moved);
            return {
              thread_id: threadId,
              deleted: false,
              partial: true,
              trash_folder: trash,
              moved_count: moved.length,
              moved,
              errors,
            };
          }
          store.removeThread(threadId);
          return {
            thread_id: threadId,
            deleted: true,
            trash_folder: trash,
            moved_count: moved.length,
            moved,
          };
        }, true),
    });

    add({
      name: "get_mailbox_stats",
      description:
        "Mailbox statistics over the last N days from INBOX + the sent folder: totals, unread/flagged, top senders/recipients, daily trend, response-time mean/median, pending replies, attachment count, 5 largest messages. Args: days (1-365, default 30).",
      inputSchema: schema({ days: { ...intOrStr, default: 30 } }),
      annotations: ann("Get Mailbox Stats", {
        readOnly: true,
        idempotent: true,
      }),
      handler: async (args) =>
        this.runStoreOperation(async () => {
          const days = coerceInt(args.days, 30, 1, 365);
          const client = this.getClient();
          const store = this.getStore();
          await store.sync(client);
          const sinceDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
          const since = [
            sinceDate.getFullYear(),
            String(sinceDate.getMonth() + 1).padStart(2, "0"),
            String(sinceDate.getDate()).padStart(2, "0"),
          ].join("-");
          const special = detectSpecialFolders(await client.listFolders());
          const inbox = await client.scanFolderStats("INBOX", since);
          let truncated = inbox.truncated;
          const sentEnvelopes: Envelope[] = [];
          for (const folder of special.sent) {
            const scanned = await client.scanFolderStats(folder, since);
            sentEnvelopes.push(...scanned.envelopes);
            truncated = truncated || scanned.truncated;
          }
          return computeMailboxStats(
            inbox.envelopes,
            sentEnvelopes,
            days,
            store,
            truncated,
          );
        }, true),
    });

    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) {
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    try {
      const result = await tool.handler(args ?? {});
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      };
    } catch (exc) {
      const text =
        exc instanceof MailError
          ? exc.message
          : `Unexpected error (${exc instanceof Error ? exc.name : "Error"}): ${exc instanceof Error ? exc.message : String(exc)}`;
      return {
        content: [{ type: "text", text }],
        isError: true,
      };
    }
  }

  listToolsPayload(): Record<string, unknown>[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));
  }
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** Serve newline-delimited JSON-RPC on stdin/stdout until EOF. */
export async function serveStdio(server: MailMcpServer): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj: Record<string, unknown>) => {
    process.stdout.write(JSON.stringify(obj) + "\n");
  };
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      write({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      continue;
    }
    const id = message.id ?? null;
    const isNotification = message.id === undefined;
    try {
      if (message.method === "initialize") {
        const params = message.params ?? {};
        const protocolVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : "2024-11-05";
        write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "qwenpawmail-mcp", version: "0.1.0" },
            instructions: SERVER_INSTRUCTIONS,
          },
        });
      } else if (message.method === "ping") {
        if (!isNotification) write({ jsonrpc: "2.0", id, result: {} });
      } else if (message.method === "tools/list") {
        write({
          jsonrpc: "2.0",
          id,
          result: { tools: server.listToolsPayload() },
        });
      } else if (message.method === "tools/call") {
        const params = message.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          typeof params.arguments === "object" &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const result = await server.callTool(name, args);
        write({ jsonrpc: "2.0", id, result });
      } else if (isNotification) {
        // notifications/* require no response.
      } else {
        write({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${message.method ?? ""}`,
          },
        });
      }
    } catch (exc) {
      if (!isNotification) {
        write({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: exc instanceof Error ? exc.message : String(exc),
          },
        });
      }
    }
  }
}

export function createMailServer(deps: MailMcpServerDeps = {}): MailMcpServer {
  return new MailMcpServer(deps);
}
