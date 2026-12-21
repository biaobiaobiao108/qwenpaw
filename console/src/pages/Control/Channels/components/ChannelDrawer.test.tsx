// @vitest-environment jsdom
/**
 * ChannelDrawer render + submit tests.
 *
 * Covers: builtin channel field branches (matrix/imessage/discord/dingtalk/
 * feishu/qq/telegram/slack/mqtt/mattermost/voice/sip/wecom/xiaoyi/wechat/
 * yuanbao/onebot), plugin-schema driven fields with localized labels
 * (resolveLocalized fallback chain), legacy custom-field fallback, matrix
 * auth-method submit branching, tool-call length gating, access control
 * gating, and the doc-link button (builtin EN/ZH + plugin schema doc_url).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { Form } from "antd";
import type { FormInstance } from "antd";
import type { ChannelSaveJob } from "../../../../api/modules/channel";
import type { ChannelQrcodeConfig } from "./useChannelQrcode";

// ---- Hoisted mocks ---------------------------------------------------------

const langRef = vi.hoisted(() => ({ current: "en" }));
const mockOpenExternalLink = vi.hoisted(() => vi.fn());
const mockConfirm = vi.hoisted(() => vi.fn());
const mockMessage = vi.hoisted(() => ({
  destroy: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

// design re-exports antd components; swap the wrapper library for antd so
// Form.useWatch / Form.useForm behave as real antd under jsdom.
vi.mock("@agentscope-ai/design", async () =>
  vi.importActual<typeof import("antd")>("antd"),
);

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === "string") return fallback;
      if (
        fallback &&
        typeof fallback === "object" &&
        "defaultValue" in (fallback as Record<string, unknown>)
      ) {
        return (fallback as { defaultValue: string }).defaultValue;
      }
      return key;
    },
    i18n: {
      get language() {
        return langRef.current;
      },
    },
  }),
}));

vi.mock("../../../../stores/agentStore", async () => {
  const { create } = await import("zustand");
  return {
    useAgentStore: create(() => ({
      selectedAgent: "agent-a",
      agents: [{ id: "agent-a", workspace_dir: "/ws" }],
    })),
  };
});

vi.mock("../../../../utils/openExternalLink", () => ({
  openExternalLink: (url: string) => mockOpenExternalLink(url),
}));

vi.mock("../../../../hooks/useAppMessage", () => ({
  useAppMessage: () => ({
    message: mockMessage,
    modal: { confirm: mockConfirm },
  }),
}));

// jsdom's matchMedia mock reports md=false, so SettingsDrawer mounts the
// vaul-based BottomSheet. Vaul schedules transition timeouts that can fire
// after the environment teardown (ReferenceError: window is not defined),
// crashing the vitest worker. The drawer chrome is covered by the
// SettingsDrawer suites; keep an inert shell exposing the [data-vaul-drawer]
// container hook (useAutoSave parents its confirm dialog with it) and the
// close button (vaul's Drawer.Close drives the whole save-on-close flow).
vi.mock("@/components/interaction/BottomSheet", async () => {
  const { useTranslation } = await import("react-i18next");
  function MockBottomSheet({
    open,
    onOpenChange,
    title,
    children,
    footer,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: ReactNode;
    children: ReactNode;
    footer?: ReactNode;
  }) {
    const { t } = useTranslation();
    return open ? (
      <div data-vaul-drawer="">
        <div>{title}</div>
        <button
          aria-label={t("common.close")}
          onClick={() => onOpenChange(false)}
        />
        <div>{children}</div>
        {footer ? <div>{footer}</div> : null}
      </div>
    ) : null;
  }
  return { default: MockBottomSheet };
});

// Capture QR-code auth callbacks so tests can drive success/error paths.
vi.mock("./QrcodeAuthBlock", () => ({
  QrcodeAuthBlock: (props: ChannelQrcodeConfig) => {
    const { channel } = props;
    return (
      <div data-testid={`qr-${channel}`}>
        <button
          data-testid={`qr-success-${channel}`}
          onClick={() => {
            let taken = false;
            let cancelled = false;
            props.onSuccess(
              {
                client_id: "cid",
                client_secret: "cs",
                app_id: "aid",
                app_secret: "as",
                bot_token: "bt",
                base_url: "https://wechat-auth.example.test",
                bot_id: "bid",
                secret: "sec",
              },
              { agentId: props.agentId, channel, token: `auth-${channel}` },
              {
                take: () => {
                  if (cancelled) return false;
                  taken = true;
                  return true;
                },
                cancel: () => {
                  if (!taken) cancelled = true;
                },
              },
            );
          }}
        >
          qr-ok
        </button>
        <button
          data-testid={`qr-expired-${channel}`}
          onClick={() => props.onError("expired")}
        >
          qr-expired
        </button>
        <button
          data-testid={`qr-failed-${channel}`}
          onClick={() => props.onError("fail")}
        >
          qr-failed
        </button>
      </div>
    );
  },
}));

import { ChannelDrawer } from "./ChannelDrawer";

// ---- Harness ---------------------------------------------------------------

interface DrawerProps {
  open?: boolean;
  activeKey?: string | null;
  activeLabel?: string;
  saving?: boolean;
  initialValues?: Record<string, unknown>;
  isBuiltin?: boolean;
  channelSchema?: unknown;
  onClose?: () => void;
  onSubmit?: (values: Record<string, unknown>) => void;
  onSubmitSnapshot?: (job: ChannelSaveJob) => Promise<void | boolean>;
  onRuntimeChange?: () => void | Promise<void>;
}

function renderDrawer(
  props: DrawerProps = {},
): { form: FormInstance } & ReturnType<typeof render> {
  let capturedForm!: FormInstance;
  function Harness() {
    const [form] = Form.useForm();
    capturedForm = form;
    return (
      <ChannelDrawer
        open={props.open ?? true}
        activeKey={props.activeKey === undefined ? "telegram" : props.activeKey}
        activeLabel={props.activeLabel ?? ""}
        form={form}
        saving={props.saving ?? false}
        initialValues={props.initialValues}
        isBuiltin={props.isBuiltin ?? true}
        channelSchema={props.channelSchema as never}
        onClose={props.onClose ?? (() => {})}
        onSubmit={props.onSubmit ?? (() => {})}
        onSubmitSnapshot={props.onSubmitSnapshot}
        onRuntimeChange={props.onRuntimeChange}
      />
    );
  }
  const utils = render(<Harness />);
  return { ...utils, form: capturedForm };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  langRef.current = "en";
  mockOpenExternalLink.mockClear();
  mockConfirm.mockClear();
  mockMessage.success.mockClear();
  mockMessage.error.mockClear();
  mockMessage.warning.mockClear();
});

afterEach(async () => {
  // Vaul schedules animation callbacks on close. Settle them while jsdom is
  // alive, including callbacks left by components unmounted during a test.
  try {
    cleanup();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

// ---- Builtin channel field branches ---------------------------------------

describe("ChannelDrawer builtin channel rendering", () => {
  it("renders discord fields", () => {
    const u2 = renderDrawer({ activeKey: "discord" });
    expect(
      screen.getAllByText("channels.wechatBotToken").length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("channels.fieldHTTPProxy")).toBeTruthy();
    u2.unmount();
  });

  it("renders feishu, qq and telegram fields", () => {
    const { unmount } = renderDrawer({ activeKey: "feishu" });
    expect(screen.getByText("channels.fieldAppID")).toBeTruthy();
    expect(screen.getByText("channels.fieldEncryptKey")).toBeTruthy();
    unmount();

    const u2 = renderDrawer({ activeKey: "qq" });
    expect(screen.getByText("channels.fieldClientSecret")).toBeTruthy();
    u2.unmount();

    const u3 = renderDrawer({ activeKey: "telegram" });
    expect(screen.getByText("channels.fieldAPIBaseURL")).toBeTruthy();
    u3.unmount();

  });

  it("renders wechat fields", () => {
    renderDrawer({ activeKey: "wechat" });
    expect(screen.getByText("channels.wechatBotToken")).toBeTruthy();
  });

  it("renders console without show_thinking/debounce and with a disabled enable switch", () => {
    renderDrawer({ activeKey: "console" });
    expect(screen.queryByText("channels.showThinking")).toBeNull();
    expect(screen.queryByText("channels.noTextDebounce")).toBeNull();
    // console is not in the access-control list
    expect(screen.queryByText("channels.accessControlDm")).toBeNull();
  });

  it("shows access control fields only for controlled channels", () => {
    const { unmount } = renderDrawer({ activeKey: "telegram" });
    expect(screen.getByText("channels.accessControlDm")).toBeTruthy();
    expect(screen.getByText("channels.requireMention")).toBeTruthy();
    unmount();

    renderDrawer({ activeKey: "sip" });
    expect(screen.queryByText("channels.accessControlDm")).toBeNull();
  });

  it("shows streaming_enabled only for streaming-capable channels", () => {
    const { unmount } = renderDrawer({ activeKey: "telegram" });
    expect(screen.getByText("channels.streamingEnabled")).toBeTruthy();
    unmount();

    const qq = renderDrawer({ activeKey: "qq" });
    expect(screen.getByText("channels.streamingEnabled")).toBeTruthy();
    qq.unmount();

    renderDrawer({ activeKey: "sip" });
    expect(screen.queryByText("channels.streamingEnabled")).toBeNull();
  });

  it.each([undefined, false, true])(
    "renders and auto-saves the Feishu broadcast filter (saved: %s)",
    async (saved) => {
      const onSubmitSnapshot = vi.fn().mockResolvedValue(true);
      renderDrawer({
        activeKey: "feishu",
        initialValues: {
          app_id: "test-app",
          app_secret: "test-secret",
          ...(saved === undefined ? {} : { ignore_mention_all: saved }),
        },
        onSubmitSnapshot,
      });
      fireEvent.click(
        screen.getByRole("button", { name: "collapsed Advanced settings" }),
      );
      const ignoreMentionAll = screen.getByRole("switch", {
        name: /^channels\.ignoreMentionAll\b/,
      });
      const checked = saved ?? false;
      expect(ignoreMentionAll).toHaveAttribute("aria-checked", String(checked));
      fireEvent.click(ignoreMentionAll);
      await waitFor(
        () =>
          expect(onSubmitSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
              channel: "feishu",
              body: expect.objectContaining({ ignore_mention_all: !checked }),
            }),
          ),
        { timeout: 2000 },
      );
    },
  );

  it("shows auto-collapse thinking only for Feishu with streaming on", () => {
    const { unmount } = renderDrawer({
      activeKey: "feishu",
      initialValues: { streaming_enabled: true },
    });
    expect(screen.getByText("channels.autoCollapseThinking")).toBeTruthy();
    unmount();

    // Hidden while streaming output is disabled.
    const off = renderDrawer({
      activeKey: "feishu",
      initialValues: { streaming_enabled: false },
    });
    expect(screen.queryByText("channels.autoCollapseThinking")).toBeNull();
    off.unmount();

    // Not offered on other streaming channels: only Feishu renders a
    // collapsible reasoning panel.
    renderDrawer({
      activeKey: "dingtalk",
      initialValues: { streaming_enabled: true },
    });
    expect(screen.queryByText("channels.autoCollapseThinking")).toBeNull();
  });

  it.each([
    ["show_tool_calls", "toolCallMaxLength"],
    ["show_tool_results", "toolResultMaxLength"],
  ])("saves %s when its length field unmounts", async (field, length) => {
    const onSubmit = vi.fn();
    renderDrawer({
      activeKey: "console",
      onSubmit,
      initialValues: {
        show_tool_calls: true,
        show_tool_results: true,
        tool_call_max_length: 200,
        tool_result_max_length: 500,
      },
    });
    expect(screen.getByText(`channels.${length}`)).toBeTruthy();
    fireEvent.click(document.getElementById(field)!);
    expect(screen.queryByText(`channels.${length}`)).toBeNull();
    await waitFor(
      () =>
        expect(onSubmit).toHaveBeenCalledWith(
          expect.objectContaining({ [field]: false }),
        ),
      { timeout: 2000 },
    );
  });
});

// ---- QR-code auth callbacks ------------------------------------------------

describe("ChannelDrawer qrcode auth callbacks", () => {
  it.each([
    {
      channel: "feishu",
      credentials: { app_id: "aid", app_secret: "as" },
      expired: "warning",
    },
    {
      channel: "wechat",
      credentials: {
        bot_token: "bt",
        base_url: "https://wechat-auth.example.test",
      },
      expired: "warning",
    },
    {
      channel: "qq",
      credentials: { app_id: "aid", client_secret: "cs" },
      expired: "warning",
    },
  ] as const)(
    "$channel fills and saves authorized credentials",
    async ({ channel, credentials, expired }) => {
      const onSubmit = vi.fn();
      const onSubmitSnapshot = vi.fn().mockResolvedValue(true);
      const { form } = renderDrawer({
        activeKey: channel,
        isBuiltin: false,
        onSubmit,
        onSubmitSnapshot,
      });
      fireEvent.click(screen.getByTestId(`qr-success-${channel}`));
      for (const [field, value] of Object.entries(credentials)) {
        expect(form.getFieldValue(field)).toBe(value);
      }
      expect(mockMessage.success).toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "common.close" }));
      await waitFor(() => expect(onSubmitSnapshot).toHaveBeenCalledOnce());
      expect(onSubmitSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "agent-a",
          channel,
          authSession: `auth-${channel}`,
          body: expect.objectContaining(credentials),
        }),
      );
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId(`qr-expired-${channel}`));
      expect(mockMessage[expired]).toHaveBeenCalled();
      mockMessage.error.mockClear();
      fireEvent.click(screen.getByTestId(`qr-failed-${channel}`));
      expect(mockMessage.error).toHaveBeenCalled();
    },
  );
});

// ---- Plugin schema fields + resolveLocalized --------------------------------

describe("ChannelDrawer plugin schema rendering", () => {
  it("renders all schema field types with localized labels", () => {
    const schema = {
      description: "Plugin description",
      doc_url: "https://example.com/docs",
      config_fields: [
        {
          name: "api_key",
          label: { en: "API Key" },
          help: { en: "help en" },
          placeholder: "pk-...",
          type: "password",
          required: true,
          default: "dflt",
        },
        { name: "max_retries", label: "Max Retries", type: "number" },
        { name: "verbose", label: "Verbose", type: "switch" },
        {
          name: "mode",
          label: "Mode",
          type: "select",
          options: ["fast", "safe"],
        },
        { name: "note", label: "Note", type: "text" },
      ],
    };
    renderDrawer({
      activeKey: "myplugin",
      isBuiltin: false,
      channelSchema: schema,
      initialValues: {},
    });

    expect(screen.getByText("Plugin description")).toBeTruthy();
    expect(screen.getByText("API Key")).toBeTruthy();
    expect(screen.getByText("Max Retries")).toBeTruthy();
    expect(screen.getByText("Verbose")).toBeTruthy();
    expect(screen.getByText("Mode")).toBeTruthy();
    expect(screen.getByText("Note")).toBeTruthy();
  });

  it("falls back through the localization chain for dict labels", () => {
    const schema = {
      config_fields: [
        // no exact "en", no short "en", prefix "en-US" matches via prefix rule
        { name: "a", label: { "en-US": "Prefix Match" }, type: "text" },
        // no english at all → chinese fallback
        { name: "b", label: { "zh-CN": "中文回退" }, type: "text" },
        // unknown locale only → any non-empty value
        { name: "c", label: { fr: "Bonjour" }, type: "text" },
        // non-string non-object → String()
        { name: "d", label: 42, type: "text" },
        // null → empty label
        { name: "e", label: null, type: "text" },
      ],
    };
    renderDrawer({
      activeKey: "myplugin",
      isBuiltin: false,
      channelSchema: schema,
      initialValues: {},
    });

    expect(screen.getByText("Prefix Match")).toBeTruthy();
    expect(screen.getByText("中文回退")).toBeTruthy();
    expect(screen.getByText("Bonjour")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
  });

  it("renders legacy custom fields inferred from initial values", () => {
    renderDrawer({
      activeKey: "legacy",
      isBuiltin: false,
      initialValues: {
        enabled: true,
        bot_prefix: "@x",
        custom_str: "v",
        custom_num: 5,
        custom_bool: true,
      },
    });
    expect(screen.getByText("Custom Fields")).toBeTruthy();
    expect(screen.getByText("custom_str")).toBeTruthy();
    expect(screen.getByText("custom_num")).toBeTruthy();
    expect(screen.getByText("custom_bool")).toBeTruthy();
    // BASE_FIELDS are not re-rendered as custom fields
    expect(screen.queryByText("bot_prefix")).toBeNull();
  });

  it("renders no extra fields when a custom channel has neither schema nor values", () => {
    renderDrawer({
      activeKey: "empty",
      isBuiltin: false,
      initialValues: undefined,
    });
    expect(screen.queryByText("Custom Fields")).toBeNull();
  });

  it("validates the wechat message merge delay validator", async () => {
    // valid integer passes
    const ok = renderDrawer({
      activeKey: "wechat",
      initialValues: { message_merge_enabled: true },
    });
    expect(screen.getByText("channels.wechatMessageMergeDelayMs")).toBeTruthy();
    await ok.form.validateFields(["message_merge_delay_ms"]);

    // empty string also passes (no-op branch)
    ok.form.setFieldsValue({ message_merge_delay_ms: "" });
    await ok.form.validateFields(["message_merge_delay_ms"]);

    // negative / non-integer rejects
    ok.form.setFieldsValue({ message_merge_delay_ms: -5 });
    await expect(
      ok.form.validateFields(["message_merge_delay_ms"]),
    ).rejects.toBeTruthy();
    ok.unmount();

    const bad = renderDrawer({
      activeKey: "wechat",
      initialValues: {
        message_merge_enabled: true,
        message_merge_delay_ms: 1.5,
      },
    });
    await expect(
      bad.form.validateFields(["message_merge_delay_ms"]),
    ).rejects.toBeTruthy();
  });

  it("renders the generic settings title when no channel is active", async () => {
    renderDrawer({ activeKey: null, activeLabel: "" });
    await screen.findByText("channels.channelSettings");
    // no form body is rendered without an active channel
    expect(screen.queryByText("channels.showToolCalls")).toBeNull();
  });
});

// ---- Doc link button ---------------------------------------------------------

describe("ChannelDrawer doc link", () => {
  it("opens the EN doc URL for builtin channels under the EN UI", () => {
    renderDrawer({ activeKey: "feishu" });
    fireEvent.click(screen.getByText("Feishu Doc"));
    expect(mockOpenExternalLink).toHaveBeenCalledWith(
      expect.stringContaining("?lang=en#Feishu"),
    );
  });

  it("opens the ZH doc URL for builtin channels under the ZH UI", () => {
    langRef.current = "zh-CN";
    renderDrawer({ activeKey: "feishu" });
    fireEvent.click(screen.getByText("Feishu Doc"));
    expect(mockOpenExternalLink).toHaveBeenCalledWith(
      expect.stringContaining("?lang=zh#"),
    );
  });

  it("renders a schema doc_url button for plugin channels", () => {
    renderDrawer({
      activeKey: "myplugin",
      isBuiltin: false,
      channelSchema: {
        doc_url: "https://example.com/docs",
        config_fields: [],
      },
      initialValues: {},
    });
    fireEvent.click(screen.getByText("Myplugin Doc"));
    expect(mockOpenExternalLink).toHaveBeenCalledWith(
      "https://example.com/docs",
    );
  });

  it("hides the plugin doc button when doc_url is not an http URL", () => {
    renderDrawer({
      activeKey: "myplugin",
      isBuiltin: false,
      channelSchema: { doc_url: "not-a-url", config_fields: [] },
      initialValues: {},
    });
    expect(screen.queryByText("Myplugin Doc")).toBeNull();
  });
});
