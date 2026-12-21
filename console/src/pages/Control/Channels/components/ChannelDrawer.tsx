import { NumberSlider } from "@/components/interaction/NumberSlider";
import { useAutoSave } from "@/hooks/useAutoSave";
import { SettingsDrawer as Drawer } from "@/components/interaction/SettingsDrawer";
import {
  Form,
  Input,
  InputNumber,
  Switch,
  Button,
  Select,
} from "@agentscope-ai/design";
import { useAppMessage } from "../../../../hooks/useAppMessage";
import { Alert, Collapse, ConfigProvider } from "antd";
import { Link as LinkOutlined } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { FormInstance } from "antd";
import { getChannelLabel, type ChannelKey } from "./constants";
import { QrcodeAuthBlock } from "./QrcodeAuthBlock";
import type { ChannelQrcodeCustody } from "./useChannelQrcode";
import {
  type ChannelSchema,
  type ChannelAuthProvenance,
  type ChannelSaveJob,
} from "../../../../api/modules/channel";
import styles from "../index.module.less";
import { useAgentStore } from "../../../../stores/agentStore";
import { openExternalLink } from "../../../../utils/openExternalLink";
import { useSettingsSearchSurface } from "@/pages/SettingsCenter/SettingsSearchRequest";
import {
  captureChannelSaveJob,
  normalizeChannelSubmitValues,
} from "./channelConfig";

const CHANNELS_WITH_ACCESS_CONTROL: ChannelKey[] = [
  "telegram",
  "discord",
  "feishu",
  "wechat",
  "qq",
];

// Doc EN URLs per channel (anchors on https://qwenpaw.agentscope.io/docs/channels)
const CHANNEL_DOC_EN_URLS: Partial<Record<ChannelKey, string>> = {
  feishu: "https://qwenpaw.agentscope.io/docs/channels/?lang=en#Feishu-Lark",
  discord: "https://qwenpaw.agentscope.io/docs/channels/?lang=en#Discord",
  qq: "https://qwenpaw.agentscope.io/docs/channels/?lang=en#QQ",
  telegram: "https://qwenpaw.agentscope.io/docs/channels/?lang=en#Telegram",
  wechat:
    "https://qwenpaw.agentscope.io/docs/channels/?lang=en#WeChat-Personal-iLink",
};

// Doc ZH URLs per channel (anchors on https://qwenpaw.agentscope.io/docs/channels)
const CHANNEL_DOC_ZH_URLS: Partial<Record<ChannelKey, string>> = {
  feishu: "https://qwenpaw.agentscope.io/docs/channels/?lang=zh#飞书",
  discord: "https://qwenpaw.agentscope.io/docs/channels/?lang=zh#Discord",
  qq: "https://qwenpaw.agentscope.io/docs/channels/?lang=zh#QQ",
  telegram: "https://qwenpaw.agentscope.io/docs/channels/?lang=zh#Telegram",
  wechat: "https://qwenpaw.agentscope.io/docs/channels/?lang=zh#微信个人iLink",
};

const TWILIO_CONSOLE_URL = "https://console.twilio.com";

const BASE_FIELDS = [
  "enabled",
  "bot_prefix",
  "show_tool_calls",
  "show_tool_results",
  "tool_call_max_length",
  "tool_result_max_length",
  "show_thinking",
  "isBuiltin",
];

// Resolve a plugin-provided localized text (a plain string or a
// locale->string dict) against the given UI language, with graceful
// fallback so a missing locale never renders blank. Long codes ("zh-CN")
// and short codes ("zh") are matched on either side via prefix matching.
// Priority: exact locale -> short code -> prefix match (short<->long) ->
// English -> Chinese -> first non-empty value.
function resolveLocalized(value: unknown, lang: string): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return String(value);

  const dict = value as Record<string, string>;
  const locale = lang || "en";
  const short = locale.split("-")[0].toLowerCase();
  // Prefix match so UI short code "zh" hits dict long key "zh-CN"
  // (and vice versa), regardless of which style the plugin used.
  const prefixKey = Object.keys(dict).find(
    (k) => k.split("-")[0].toLowerCase() === short && !!dict[k],
  );

  const exactMatch = dict[locale];
  const shortMatch = dict[short];
  const prefixMatch = prefixKey ? dict[prefixKey] : undefined;
  const englishFallback = dict["en-US"] || dict["en"];
  const chineseFallback = dict["zh-CN"] || dict["zh"];
  const anyNonEmpty = Object.values(dict).find((v) => !!v);

  return (
    exactMatch ||
    shortMatch ||
    prefixMatch ||
    englishFallback ||
    chineseFallback ||
    anyNonEmpty ||
    ""
  );
}

interface ChannelDrawerProps {
  open: boolean;
  activeKey: ChannelKey | null;
  activeLabel: string;
  form: FormInstance<Record<string, unknown>>;
  saving: boolean;
  initialValues: Record<string, unknown> | undefined;
  isBuiltin: boolean;
  channelSchema?: ChannelSchema;
  channelSchemaLoading?: boolean;
  onRuntimeChange?: () => void | Promise<void>;
  onClose: () => void;
  onSubmit: (
    values: Record<string, unknown>,
  ) => void | boolean | Promise<void | boolean>;
  onSubmitSnapshot?: (job: ChannelSaveJob) => Promise<void | boolean>;
}

export function ChannelDrawer({
  open,
  activeKey,
  activeLabel,
  form,
  initialValues,
  isBuiltin,
  channelSchema,
  channelSchemaLoading,
  onClose,
  onSubmit,
  onSubmitSnapshot,
}: ChannelDrawerProps) {
  const { t, i18n } = useTranslation();
  const searchRequest = useSettingsSearchSurface("channels", open);
  const [expandedSections, setExpandedSections] = useState<string[]>([]);
  useEffect(() => {
    if (open)
      setExpandedSections(
        searchRequest?.surface === "channel"
          ? ["advanced"]
          : activeKey === "console"
          ? ["presentation"]
          : [],
      );
  }, [open, activeKey, searchRequest]);
  const disclosureProps = {
    activeKey: expandedSections,
    onChange: (keys: string | string[]) =>
      setExpandedSections(Array.isArray(keys) ? keys : [keys]),
  };
  const { selectedAgent, agents } = useAgentStore();
  const agentId = selectedAgent || "default";
  const formRevision = useRef(0);
  const scopeGeneration = useRef(0);
  const authorization = useRef<{
    provenance: ChannelAuthProvenance;
    fields: string[];
    receipt: { credentials?: Record<string, unknown> };
    custody: ChannelQrcodeCustody;
  }>();
  const pendingValidation = useRef<Promise<boolean>>();
  const invalidateScope = useCallback(() => {
    scopeGeneration.current += 1;
    formRevision.current += 1;
    authorization.current?.custody.cancel();
    authorization.current = undefined;
    pendingValidation.current = undefined;
  }, []);
  useLayoutEffect(invalidateScope, [agentId, activeKey, open, invalidateScope]);
  useLayoutEffect(() => {
    const unsubscribe = useAgentStore.subscribe((next, previous) => {
      if (next.selectedAgent !== previous.selectedAgent) invalidateScope();
    });
    return () => {
      unsubscribe();
      invalidateScope();
    };
  }, [invalidateScope]);
  const currentAgent = agents.find((a) => a.id === selectedAgent);
  const defaultMediaDir = currentAgent?.workspace_dir
    ? `${currentAgent.workspace_dir}/media`
    : "~/.qwenpaw/media";
  const currentLang = i18n.language?.startsWith("zh") ? "zh" : "en";
  const qrcodeAuthProps = {
    available:
      !channelSchemaLoading &&
      (channelSchema?.qrcode_available ??
        !["running", "stopping"].includes(channelSchema?.availability ?? "")),
    unavailableText:
      !channelSchemaLoading && channelSchema?.availability === "missing_code"
        ? t("channels.qrcodeInstallRequired")
        : undefined,
  };
  const label = activeKey ? getChannelLabel(activeKey, t) : activeLabel;
  const { message } = useAppMessage();
  const formInitialValues: Record<string, unknown> = {
    ...(activeKey !== "console" ? { no_text_debounce: true } : {}),
    ...(activeKey === "feishu" ? { ignore_mention_all: false } : {}),
    ...initialValues,
  };
  const feishuDomain = (Form.useWatch("domain", form) as string) || "feishu";
  const showToolCalls = Form.useWatch("show_tool_calls", form) ?? true;
  const showToolResults = Form.useWatch("show_tool_results", form) ?? true;
  const streamingEnabled = Form.useWatch("streaming_enabled", form) ?? false;

  // ── Access control fields (shared across multiple channels) ──────────────

  const renderAccessControlFields = () => (
    <>
      <Form.Item
        name="access_control_dm"
        data-settings-target="channels.accessControlDm"
        label={t("channels.accessControlDm")}
        valuePropName="checked"
        tooltip={t("channels.accessControlDmTooltip")}
      >
        <Switch />
      </Form.Item>
      <Form.Item
        name="access_control_group"
        data-settings-target="channels.accessControlGroup"
        label={t("channels.accessControlGroup")}
        valuePropName="checked"
        tooltip={t("channels.accessControlGroupTooltip")}
      >
        <Switch />
      </Form.Item>
      <Form.Item
        name="require_mention"
        data-settings-target="channels.requireMention"
        label={t("channels.requireMention")}
        valuePropName="checked"
        tooltip={t("channels.requireMentionTooltip")}
      >
        <Switch />
      </Form.Item>
    </>
  );

  // ── Builtin channel-specific fields ─────────────────────────────────────

  const renderKnownChannelFields = (key: ChannelKey) => {
    switch (key) {
      case "discord":
        return (
          <>
            <Form.Item
              name="bot_token"
              label={t("channels.wechatBotToken")}
              rules={[{ required: true }]}
            >
              <Input.Password placeholder={t("channels.discordBotToken")} />
            </Form.Item>
            <Form.Item name="http_proxy" label={t("channels.fieldHTTPProxy")}>
              <Input placeholder="http://127.0.0.1:18118" />
            </Form.Item>
            <Form.Item
              name="http_proxy_auth"
              label={t("channels.fieldHTTPProxyAuth")}
            >
              <Input placeholder="user:password" />
            </Form.Item>
            <Form.Item
              name="accept_bot_messages"
              label={t("channels.acceptBotMessages")}
              valuePropName="checked"
              tooltip={t("channels.acceptBotMessagesTooltip")}
            >
              <Switch />
            </Form.Item>
            <Form.Item name="media_dir" label={t("channels.wechatMediaDir")}>
              <Input placeholder={defaultMediaDir} />
            </Form.Item>
          </>
        );

      case "feishu":
        return (
          <>
            <Form.Item
              name="domain"
              label={t("channels.feishuRegion")}
              initialValue="feishu"
              tooltip={t("channels.feishuRegionTooltip")}
            >
              <Select>
                <Select.Option value="feishu">
                  {t("channels.feishuChina")}
                </Select.Option>
                <Select.Option value="lark">
                  {t("channels.feishuInternational")}
                </Select.Option>
              </Select>
            </Form.Item>
            <ConfigProvider prefixCls="ant">
              <Alert
                type="info"
                showIcon
                message={t("channels.feishuScanGuide")}
                style={{ marginBottom: 16 }}
              />
            </ConfigProvider>
            <QrcodeAuthBlock
              {...qrcodeAuthProps}
              agentId={agentId}
              label={t("channels.feishuScanLogin")}
              buttonText={t("channels.feishuGetQrcode")}
              imageAlt="Feishu QR Code"
              hintText={t("channels.feishuScanHint")}
              channel="feishu"
              successStatus="success"
              successCredentialKey="app_id"
              pollInterval={2000}
              params={{ domain: feishuDomain }}
              onSuccess={(credentials, provenance, custody) => {
                acceptCredentials(
                  {
                    app_id: credentials.app_id,
                    app_secret: credentials.app_secret,
                  },
                  provenance,
                  custody,
                );
                message.success(t("channels.feishuAuthSuccess"));
              }}
              onError={(type) => {
                if (type === "expired") {
                  message.warning(t("channels.feishuQrcodeExpired"));
                } else {
                  message.error(t("channels.feishuQrcodeFailed"));
                }
              }}
            />
            <Form.Item
              name="app_id"
              label={t("channels.fieldAppID")}
              rules={[{ required: true }]}
            >
              <Input placeholder="cli_xxx" />
            </Form.Item>
            <Form.Item
              name="app_secret"
              label={t("channels.fieldAppSecret")}
              rules={[{ required: true }]}
            >
              <Input.Password placeholder="App Secret" />
            </Form.Item>
            <Form.Item name="encrypt_key" label={t("channels.fieldEncryptKey")}>
              <Input placeholder="Optional, for event encryption" />
            </Form.Item>
            <Form.Item
              name="verification_token"
              label={t("channels.fieldVerificationToken")}
            >
              <Input placeholder="Optional" />
            </Form.Item>
            <Form.Item name="media_dir" label={t("channels.wechatMediaDir")}>
              <Input placeholder={defaultMediaDir} />
            </Form.Item>
            <Form.Item
              name="share_session_in_group"
              label={t("channels.shareSessionInGroup")}
              valuePropName="checked"
              tooltip={t("channels.shareSessionInGroupTooltip")}
            >
              <Switch />
            </Form.Item>
          </>
        );

      case "qq":
        return (
          <>
            <ConfigProvider prefixCls="ant">
              <Alert
                type="info"
                showIcon
                message={t("channels.qqSetupGuide")}
                style={{ marginBottom: 16 }}
              />
            </ConfigProvider>
            <QrcodeAuthBlock
              {...qrcodeAuthProps}
              agentId={agentId}
              label={t("channels.qqScanAuth")}
              buttonText={t("channels.qqGetQrcode")}
              imageAlt="QQ QR Code"
              hintText={t("channels.qqScanHint")}
              channel="qq"
              successStatus="success"
              successCredentialKey="app_id"
              pollInterval={2000}
              pollTimeout={300000}
              maxPollCount={180}
              onSuccess={(credentials, provenance, custody) => {
                acceptCredentials(
                  {
                    app_id: credentials.app_id,
                    client_secret: credentials.client_secret,
                    user_openid: credentials.user_openid,
                  },
                  provenance,
                  custody,
                );
                message.success(t("channels.qqAuthSuccess"));
              }}
              onError={(type) => {
                if (type === "expired") {
                  message.warning(t("channels.qqQrcodeExpired"));
                } else {
                  message.error(t("channels.qqQrcodeFailed"));
                }
              }}
            />
            <Form.Item
              name="app_id"
              label={t("channels.fieldAppID")}
              rules={[{ required: true }]}
            >
              <Input />
            </Form.Item>
            <Form.Item
              name="client_secret"
              label={t("channels.fieldClientSecret")}
              rules={[{ required: true }]}
            >
              <Input.Password />
            </Form.Item>
            <Form.Item name="user_openid" hidden>
              <Input />
            </Form.Item>
            <Form.Item
              name="ack_message"
              label={t("channels.ackMessage")}
              tooltip={t("channels.ackMessageTooltip")}
            >
              <Input placeholder={t("channels.ackMessagePlaceholder")} />
            </Form.Item>
          </>
        );

      case "telegram":
        return (
          <>
            <Form.Item
              name="bot_token"
              label={t("channels.wechatBotToken")}
              rules={[{ required: true }]}
            >
              <Input.Password placeholder="Telegram bot token from BotFather" />
            </Form.Item>
            <Form.Item name="base_url" label={t("channels.fieldAPIBaseURL")}>
              <Input placeholder="https://tg-api.yourdomain.com" />
            </Form.Item>
            <Form.Item name="http_proxy" label={t("channels.fieldHTTPProxy")}>
              <Input placeholder="http://127.0.0.1:18118" />
            </Form.Item>
            <Form.Item
              name="http_proxy_auth"
              label={t("channels.fieldHTTPProxyAuth")}
            >
              <Input placeholder="user:password" />
            </Form.Item>
            <Form.Item
              name="show_typing"
              label={t("channels.fieldShowTyping")}
              valuePropName="checked"
            >
              <Switch />
            </Form.Item>
          </>
        );

      case "wechat":
        return (
          <>
            <ConfigProvider prefixCls="ant">
              <Alert
                type="info"
                showIcon
                message={t("channels.wechatSetupGuide")}
                style={{ marginBottom: 16 }}
              />
              <Alert
                type="warning"
                showIcon
                message={t("channels.wechatContextTokenLimit")}
                style={{ marginBottom: 16 }}
              />
            </ConfigProvider>
            <QrcodeAuthBlock
              {...qrcodeAuthProps}
              agentId={agentId}
              label={t("channels.wechatScanLogin")}
              buttonText={t("channels.wechatGetQrcode")}
              imageAlt="WeChat QR Code"
              hintText={t("channels.wechatScanHint")}
              channel="wechat"
              successStatus="confirmed"
              successCredentialKey="bot_token"
              pollInterval={2000}
              onSuccess={(credentials, provenance, custody) => {
                acceptCredentials(
                  {
                    bot_token: credentials.bot_token,
                    ...(credentials.base_url
                      ? { base_url: credentials.base_url }
                      : {}),
                  },
                  provenance,
                  custody,
                );
                message.success(t("channels.wechatLoginSuccess"));
              }}
              onError={(type) => {
                if (type === "expired") {
                  message.warning(t("channels.wechatQrcodeExpired"));
                } else if (type === "account-in-use") {
                  message.error(t("channels.botConflictTitle"));
                } else {
                  message.error(t("channels.wechatQrcodeFailed"));
                }
              }}
            />
            <Form.Item
              name="bot_token"
              label={t("channels.wechatBotToken")}
              tooltip={t("channels.wechatBotTokenTooltip")}
            >
              <Input.Password
                placeholder={t("channels.wechatBotTokenPlaceholder")}
              />
            </Form.Item>
            <Form.Item
              name="bot_token_file"
              label={t("channels.wechatBotTokenFile")}
              tooltip={t("channels.wechatBotTokenFileTooltip")}
            >
              <Input placeholder="<workspace>/wechat/wechat_bot_token" />
            </Form.Item>
            <Form.Item name="media_dir" label={t("channels.wechatMediaDir")}>
              <Input placeholder={defaultMediaDir} />
            </Form.Item>
            <Form.Item
              name="message_merge_enabled"
              label={t("channels.wechatMessageMerge")}
              valuePropName="checked"
              tooltip={t("channels.wechatMessageMergeTooltip")}
            >
              <Switch />
            </Form.Item>
            <Form.Item
              noStyle
              shouldUpdate={(prev, cur) =>
                prev.message_merge_enabled !== cur.message_merge_enabled
              }
            >
              {({ getFieldValue }) =>
                getFieldValue("message_merge_enabled") ? (
                  <Form.Item
                    name="message_merge_delay_ms"
                    label={t("channels.wechatMessageMergeDelayMs")}
                    tooltip={t("channels.wechatMessageMergeDelayMsTooltip")}
                    initialValue={0}
                    rules={[
                      {
                        validator: (_: unknown, value: unknown) => {
                          if (
                            value === null ||
                            value === undefined ||
                            value === ""
                          ) {
                            return Promise.resolve();
                          }
                          const num = Number(value);
                          if (!Number.isInteger(num) || num < 0) {
                            return Promise.reject(
                              new Error(
                                t(
                                  "channels.wechatMessageMergeDelayMsValidation",
                                ),
                              ),
                            );
                          }
                          return Promise.resolve();
                        },
                      },
                    ]}
                  >
                    <InputNumber
                      min={0}
                      step={100}
                      style={{ width: "100%" }}
                      placeholder="0"
                    />
                  </Form.Item>
                ) : null
              }
            </Form.Item>
          </>
        );

      default:
        return null;
    }
  };

  // ── Custom channel fields (key-value editor) ─────────────────────────────

  const renderStructuredField = (
    name: string,
    label: string,
    kind?: "array" | "object",
    required = false,
    defaultValue?: unknown,
  ) => (
    <Form.Item
      key={name}
      name={name}
      label={label}
      required={required}
      initialValue={defaultValue}
      getValueProps={(value) => ({
        value:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      })}
      normalize={(value: string) => {
        if (!value.trim()) return undefined;
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }}
      rules={[
        {
          validator: (_, value) => {
            if (value === undefined || value === null) {
              return required
                ? Promise.reject(new Error(`Please enter ${label}`))
                : Promise.resolve();
            }
            return typeof value === "object" &&
              (kind === undefined ||
                (kind === "array"
                  ? Array.isArray(value)
                  : !Array.isArray(value)))
              ? Promise.resolve()
              : Promise.reject(new Error("Enter a valid JSON object or array"));
          },
        },
      ]}
    >
      <Input.TextArea autoSize={{ minRows: 2, maxRows: 10 }} />
    </Form.Item>
  );

  const renderCustomExtraFields = (
    values: Record<string, unknown> | undefined,
  ) => {
    // If we have a schema from the plugin system, render based on it
    if (channelSchema && channelSchema.config_fields.length > 0) {
      return (
        <>
          {channelSchema.description && (
            <div className={styles.schemaDescription}>
              {channelSchema.description}
            </div>
          )}
          {channelSchema.config_fields
            .filter((field) => !BASE_FIELDS.includes(field.name))
            .map((field) => {
              const fieldLabel = resolveLocalized(field.label, i18n.language);
              const fieldHelp =
                resolveLocalized(field.help, i18n.language) || undefined;
              const fieldPlaceholder = resolveLocalized(
                field.placeholder,
                i18n.language,
              );
              const rules = field.required
                ? [{ required: true, message: `Please enter ${fieldLabel}` }]
                : undefined;

              switch (field.type) {
                case "json":
                  return renderStructuredField(
                    field.name,
                    fieldLabel,
                    field.json_type,
                    field.required,
                    field.default,
                  );
                case "password":
                  return (
                    <Form.Item
                      key={field.name}
                      name={field.name}
                      label={fieldLabel}
                      rules={rules}
                      tooltip={fieldHelp}
                      initialValue={field.default}
                    >
                      <Input.Password placeholder={fieldPlaceholder} />
                    </Form.Item>
                  );
                case "number":
                  return (
                    <Form.Item
                      key={field.name}
                      name={field.name}
                      label={fieldLabel}
                      rules={rules}
                      tooltip={fieldHelp}
                      initialValue={field.default}
                    >
                      <InputNumber
                        style={{ width: "100%" }}
                        placeholder={fieldPlaceholder}
                      />
                    </Form.Item>
                  );
                case "switch":
                  return (
                    <Form.Item
                      key={field.name}
                      name={field.name}
                      label={fieldLabel}
                      valuePropName="checked"
                      tooltip={fieldHelp}
                      initialValue={field.default}
                    >
                      <Switch />
                    </Form.Item>
                  );
                case "select":
                  return (
                    <Form.Item
                      key={field.name}
                      name={field.name}
                      label={fieldLabel}
                      rules={rules}
                      tooltip={fieldHelp}
                      initialValue={field.default}
                    >
                      <Select
                        placeholder={fieldPlaceholder}
                        options={(field.options || []).map((opt) => ({
                          label: opt,
                          value: opt,
                        }))}
                      />
                    </Form.Item>
                  );
                default:
                  return (
                    <Form.Item
                      key={field.name}
                      name={field.name}
                      label={fieldLabel}
                      rules={rules}
                      tooltip={fieldHelp}
                      initialValue={field.default}
                    >
                      <Input placeholder={fieldPlaceholder} />
                    </Form.Item>
                  );
              }
            })}
        </>
      );
    }

    // Fallback: infer field types from existing values (legacy behavior)
    if (!values) return null;
    const extraKeys = Object.keys(values).filter(
      (k) => !BASE_FIELDS.includes(k),
    );
    if (extraKeys.length === 0) return null;

    return (
      <>
        <div style={{ marginBottom: 8, fontWeight: 500 }}>Custom Fields</div>
        {extraKeys.map((fieldKey) => {
          const value = values[fieldKey];
          if (value === null || typeof value === "object")
            return renderStructuredField(fieldKey, fieldKey);
          return (
            <Form.Item
              key={fieldKey}
              name={fieldKey}
              label={fieldKey}
              valuePropName={typeof value === "boolean" ? "checked" : "value"}
            >
              {typeof value === "boolean" ? (
                <Switch />
              ) : typeof value === "number" ? (
                <InputNumber style={{ width: "100%" }} />
              ) : (
                <Input />
              )}
            </Form.Item>
          );
        })}
      </>
    );
  };

  // ── Drawer title ─────────────────────────────────────────────────────────

  const drawerTitle = (
    <div className={styles.drawerTitle}>
      <span>
        {label
          ? `${label} ${t("channels.settings")}`
          : t("channels.channelSettings")}
      </span>
      {activeKey &&
        CHANNEL_DOC_EN_URLS[activeKey] &&
        CHANNEL_DOC_ZH_URLS[activeKey] && (
          <Button
            type="text"
            size="small"
            icon={<LinkOutlined size="1em" />}
            onClick={() => {
              const url =
                CHANNEL_DOC_EN_URLS[activeKey]! ||
                CHANNEL_DOC_ZH_URLS[activeKey]!;
              const isQwenPawDoc = url.includes(
                "qwenpaw.agentscope.io/docs/channels/",
              );
              const finalUrl =
                isQwenPawDoc && currentLang === "zh"
                  ? CHANNEL_DOC_ZH_URLS[activeKey]!
                  : CHANNEL_DOC_EN_URLS[activeKey]!;
              openExternalLink(finalUrl);
            }}
            className={styles.dingtalkDocBtn}
            style={{ color: "var(--app-accent)" }}
          >
            {label} Doc
          </Button>
        )}
      {/* Plugin channels: doc button driven by schema.doc_url.
          Guarded so built-in channels (present in the maps above) never
          reach this branch, keeping their behavior byte-for-byte. */}
      {(() => {
        if (!activeKey) return null;
        if (CHANNEL_DOC_EN_URLS[activeKey] || CHANNEL_DOC_ZH_URLS[activeKey])
          return null;
        const url = resolveLocalized(channelSchema?.doc_url, i18n.language);
        if (!/^https?:\/\//i.test(url)) return null;
        return (
          <Button
            type="text"
            size="small"
            icon={<LinkOutlined size="1em" />}
            onClick={() => openExternalLink(url)}
            className={styles.dingtalkDocBtn}
            style={{ color: "var(--app-accent)" }}
          >
            {label} Doc
          </Button>
        );
      })()}
      {activeKey === "voice" && (
        <Button
          type="text"
          size="small"
          icon={<LinkOutlined size="1em" />}
          onClick={() => openExternalLink(TWILIO_CONSOLE_URL)}
          className={styles.dingtalkDocBtn}
          style={{ color: "var(--app-accent)" }}
        >
          {t("channels.voiceSetupLink")}
        </Button>
      )}
    </div>
  );

  // ── Render ───────────────────────────────────────────────────────────────

  const prepareSave = async (
    enqueue?: (save: () => Promise<boolean>) => void,
  ) => {
    if (!activeKey) return undefined;
    const readValues = () => {
      const values = form.getFieldsValue();
      // QR providers can return credentials without a visible form item.
      for (const field of authorization.current?.fields ?? [])
        values[field] = form.getFieldValue(field);
      return values;
    };
    // Registration changes when conditional controls mount/unmount. Observe
    // the full store for edits, but submit only active fields after validation.
    const validationValues = JSON.stringify(form.getFieldsValue(true));
    const validationFields = JSON.stringify(Object.keys(form.getFieldsValue()));
    const revision = formRevision.current;
    const generation = scopeGeneration.current;
    const capturedAuthorization = authorization.current
      ? {
          provenance: { ...authorization.current.provenance },
          fields: [...authorization.current.fields],
          receipt: authorization.current.receipt,
          custody: authorization.current.custody,
        }
      : undefined;
    const currentScope = () =>
      generation === scopeGeneration.current &&
      (useAgentStore.getState().selectedAgent || "default") === agentId;
    const current = () =>
      currentScope() &&
      revision === formRevision.current &&
      JSON.stringify(form.getFieldsValue(true)) === validationValues;
    try {
      await form.validateFields();
    } catch (error) {
      // A field's own onChange validation can supersede the eager whole-form
      // validation. Revalidate once, only while this exact snapshot is current.
      if (
        !current() ||
        !error ||
        typeof error !== "object" ||
        !("outOfDate" in error) ||
        error.outOfDate !== true ||
        !("errorFields" in error) ||
        !Array.isArray(error.errorFields) ||
        error.errorFields.length !== 0
      )
        return undefined;
      try {
        await form.validateFields();
      } catch {
        return undefined;
      }
    }
    if (!current()) return undefined;
    if (
      JSON.stringify(Object.keys(form.getFieldsValue())) !== validationFields
    ) {
      try {
        await form.validateFields();
      } catch {
        return undefined;
      }
      if (!current()) return undefined;
    }
    const snapshot = { ...initialValues, ...structuredClone(readValues()) };
    const body = snapshot;
    const job = captureChannelSaveJob({
      agentId,
      channel: activeKey,
      body: normalizeChannelSubmitValues(activeKey, body),
      authSession: capturedAuthorization?.provenance.token,
      formRevision: revision,
    });
    // Validation transfers custody to this immutable task. Later navigation,
    // unmount or retry must not reread the form or discard the validated write.
    const save = async () => {
      const committed = capturedAuthorization?.receipt.credentials;
      const alreadyCommitted =
        committed &&
        job.authSession &&
        capturedAuthorization.provenance.agentId === job.agentId &&
        capturedAuthorization.provenance.channel === job.channel &&
        capturedAuthorization.provenance.token === job.authSession &&
        Object.entries(committed).every(
          ([key, value]) => job.body[key] === value,
        );
      const submittedJob = alreadyCommitted
        ? captureChannelSaveJob({ ...job, authSession: undefined })
        : job;
      let saved: void | boolean = undefined;
      if (onSubmitSnapshot) saved = await onSubmitSnapshot(submittedJob);
      else {
        if (job.authSession)
          throw new Error("Authorization save requires its session provenance");
        return (await onSubmit(job.body)) !== false;
      }
      if (saved === false) return true;
      if (saved === true && capturedAuthorization && submittedJob.authSession) {
        // Only this authorization batch shares the receipt. Its queued jobs
        // retain it across navigation; the next scope cannot acquire it.
        capturedAuthorization.receipt.credentials = Object.fromEntries(
          capturedAuthorization.fields.map((key) => [key, job.body[key]]),
        );
      }
      if (
        saved === true &&
        currentScope() &&
        authorization.current?.provenance.token === job.authSession
      ) {
        authorization.current = undefined;
      }
      return true;
    };
    // Claim and enqueue without an intervening await: cleanup must see either
    // an owned QR session or a validated task already in the existing queue.
    if (capturedAuthorization && !capturedAuthorization.custody.take())
      return undefined;
    enqueue?.(save);
    return save;
  };
  const { schedule, flush, requestClose } = useAutoSave(async () => {
    const save = await prepareSave();
    return save ? save() : false;
  });
  const validateAndSchedule = () => {
    pendingValidation.current = prepareSave(schedule)
      .then((save) => !!save)
      .catch(() => {
        message.error(t("common.autoSaveFailed"));
        return false;
      });
  };
  const scheduleSnapshot = (changed: Record<string, unknown>) => {
    formRevision.current += 1;
    if (authorization.current?.fields.some((field) => field in changed)) {
      authorization.current.custody.cancel();
      authorization.current = undefined;
    }
    validateAndSchedule();
  };
  const acceptCredentials = (
    values: Record<string, string>,
    provenance: ChannelAuthProvenance,
    custody: ChannelQrcodeCustody,
  ) => {
    if (provenance.agentId !== agentId || provenance.channel !== activeKey)
      return;
    form.setFieldsValue(values);
    formRevision.current += 1;
    authorization.current = {
      provenance: { ...provenance },
      custody,
      receipt: {},
      fields: [
        ...Object.keys(values),
        "bot_token_file",
        ...(activeKey === "wechat" ? ["base_url"] : []),
      ],
    };
    validateAndSchedule();
  };

  return (
    <Drawer
      width={640}
      placement="right"
      title={drawerTitle}
      open={open}
      onClose={() => {
        const generation = scopeGeneration.current;
        void (async () => {
          const validated = await pendingValidation.current;
          if (generation !== scopeGeneration.current) return;
          if (validated === false) schedule();
          await requestClose(() => {
            if (generation === scopeGeneration.current) onClose();
          });
        })();
      }}
      destroyOnHidden
      footer={null}
      key={activeKey} // Force remount when switching channels
    >
      {channelSchema?.availability && (
        <Alert
          type="info"
          showIcon
          message={t(
            `channels.runtime.${channelSchema.availability}`,
            channelSchema.availability.replace(/_/g, " "),
          )}
          description={channelSchema.diagnostic || undefined}
        />
      )}
      {activeKey && (
        <Form
          form={form}
          data-settings-target={activeKey ? `channel:${activeKey}` : undefined}
          layout="vertical"
          className={styles.channelForm}
          initialValues={formInitialValues}
          onFinishFailed={() =>
            setExpandedSections([
              "credentials",
              "delivery",
              "presentation",
              "advanced",
            ])
          }
          onValuesChange={scheduleSnapshot}
          onFinish={() => void flush()}
        >
          <Form.Item
            className={styles.channelEnabled}
            hidden={activeKey === "console"}
            name="enabled"
            label={t("common.enabled")}
            valuePropName="checked"
          >
            <Switch disabled={activeKey === "console"} />
          </Form.Item>

          {renderKnownChannelFields(channelSchema?.form_kind ?? activeKey) ??
            (isBuiltin ? null : renderCustomExtraFields(initialValues))}

          <Collapse
            {...disclosureProps}
            className={styles.channelDisclosure}
            ghost
            items={[
              {
                key: "presentation",
                label: t(
                  "channels.presentationSettings",
                  "Message presentation",
                ),
                forceRender: true,
                children: (
                  <div className={styles.presentationGrid}>
                    {" "}
                    {activeKey !== "voice" && (
                      <Form.Item
                        name="bot_prefix"
                        label={t("channels.botPrefix")}
                      >
                        <Input placeholder="@bot" />
                      </Form.Item>
                    )}
                    <>
                      <Form.Item
                        name="show_tool_calls"
                        label={t("channels.showToolCalls")}
                        valuePropName="checked"
                        tooltip={t("channels.showToolCallsTooltip")}
                      >
                        <Switch />
                      </Form.Item>
                      {showToolCalls && (
                        <Form.Item
                          name="tool_call_max_length"
                          label={t("channels.toolCallMaxLength")}
                          tooltip={t("channels.toolMaxLengthTooltip")}
                        >
                          <NumberSlider
                            min={0}
                            max={2000}
                            label={t("channels.toolCallMaxLength")}
                          />
                        </Form.Item>
                      )}
                      <Form.Item
                        name="show_tool_results"
                        label={t("channels.showToolResults")}
                        valuePropName="checked"
                        tooltip={t("channels.showToolResultsTooltip")}
                      >
                        <Switch />
                      </Form.Item>
                      {showToolResults && (
                        <Form.Item
                          name="tool_result_max_length"
                          label={t("channels.toolResultMaxLength")}
                          tooltip={t("channels.toolMaxLengthTooltip")}
                        >
                          <NumberSlider
                            min={0}
                            max={2000}
                            label={t("channels.toolResultMaxLength")}
                          />
                        </Form.Item>
                      )}
                      {activeKey !== "console" && (
                        <Form.Item
                          name="show_thinking"
                          label={t("channels.showThinking")}
                          valuePropName="checked"
                          tooltip={t("channels.showThinkingTooltip")}
                        >
                          <Switch />
                        </Form.Item>
                      )}
                    </>
                    {(activeKey === "telegram" ||
                      activeKey === "feishu" ||
                      activeKey === "qq" ||
                      activeKey === "discord") && (
                      <>
                        <Form.Item
                          name="streaming_enabled"
                          label={t("channels.streamingEnabled")}
                          valuePropName="checked"
                          tooltip={
                            activeKey === "feishu"
                              ? t("channels.streamingEnabledFeishuHint")
                              : activeKey === "qq"
                              ? t("channels.streamingEnabledQQHint")
                              : undefined
                          }
                        >
                          <Switch />
                        </Form.Item>
                        {activeKey === "feishu" && streamingEnabled && (
                          <Form.Item
                            name="auto_collapse_thinking"
                            label={t("channels.autoCollapseThinking")}
                            valuePropName="checked"
                            tooltip={t("channels.autoCollapseThinkingTooltip")}
                          >
                            <Switch />
                          </Form.Item>
                        )}
                      </>
                    )}
                  </div>
                ),
              },
            ]}
          />

          {searchRequest?.surface === "channel" &&
            !searchRequest.channelKey &&
            activeKey &&
            !CHANNELS_WITH_ACCESS_CONTROL.includes(activeKey) && (
              <Alert
                type="info"
                data-settings-target={searchRequest.targetId}
                message={t(
                  "settingsCenter.searchUnsupportedChannel",
                  "This channel does not support these access control settings.",
                )}
              />
            )}
          {activeKey !== "console" && (
            <Collapse
              {...disclosureProps}
              ghost
              className={styles.channelDisclosure}
              items={[
                {
                  key: "advanced",
                  label: t("channels.advancedSettings", "Advanced settings"),
                  forceRender: true,
                  children: (
                    <>
                      {" "}
                      {CHANNELS_WITH_ACCESS_CONTROL.includes(activeKey) &&
                        renderAccessControlFields()}
                      {activeKey === "feishu" && (
                        <Form.Item
                          name="ignore_mention_all"
                          label={t("channels.ignoreMentionAll")}
                          valuePropName="checked"
                          tooltip={t("channels.ignoreMentionAllTooltip")}
                        >
                          <Switch />
                        </Form.Item>
                      )}
                      {activeKey !== "console" && (
                        <Form.Item
                          className={styles.noTextDebounceItem}
                          name="no_text_debounce"
                          label={t("channels.noTextDebounce")}
                          valuePropName="checked"
                          tooltip={t("channels.noTextDebounceTooltip")}
                        >
                          <Switch />
                        </Form.Item>
                      )}
                    </>
                  ),
                },
              ]}
            />
          )}
        </Form>
      )}
    </Drawer>
  );
}
