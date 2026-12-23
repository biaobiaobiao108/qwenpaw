import { Link, useInRouterContext } from "react-router-dom";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Switch } from "@agentscope-ai/design";
import { request } from "../../../api/request";
import { toolsApi, type ToolInfo } from "../../../api/modules/tools";
import { TOOL_GROUPS, toolGroup } from "./toolPresentation";
import styles from "./index.module.less";

type Settings = {
  native_search: "off" | "auto" | "native";
  dynamic_loading: boolean | null;
  model: string;
  auto: string | null;
  native: string | null;
};
export function Capabilities({
  agent,
  tools,
  refresh,
  disabled,
}: {
  agent: string;
  tools: ToolInfo[];
  refresh: () => Promise<void>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const routed = useInRouterContext();
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError(false);
    request<Settings>("/tools/capabilities/config", {
      headers: { "X-Agent-Id": agent },
    })
      .then((data) => {
        if (live) setSettings(data);
      })
      .catch(() => {
        if (live) setError(true);
      });
    return () => {
      live = false;
    };
  }, [agent, attempt]);
  async function save(patch: Record<string, unknown>) {
    if (!settings || busy || disabled) return;
    setBusy(true);
    setError(false);
    try {
      await toolsApi.updateToolConfig("capabilities", patch, agent);
      if (patch.enabled_tools) await refresh();
      else setSettings({ ...settings, ...patch });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const mode = settings?.native_search ?? "off";
  const adapter = mode !== "off" ? settings?.[mode] : null;
  const loadingMode =
    settings?.dynamic_loading === null ||
    settings?.dynamic_loading === undefined
      ? "auto"
      : settings.dynamic_loading
        ? "on"
        : "off";
  return (
    <div className={styles.capabilities}>
      {error && (
        <div aria-live="polite">
          {t(settings ? "tools.configSaveError" : "tools.loadError")}{" "}
          <Button
            aria-label={
              t("tools.webSearchProviderLabel") + " · " + t("common.retry")
            }
            onClick={() => retry((n) => n + 1)}
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {settings && (
        <>
          <div
            className={styles.capRow}
            data-settings-target="tools.webSearchProviderLabel"
          >
            <div>
              <strong>{t("tools.webSearchProviderLabel")}</strong>
              <p>{t("tools.searchNote")}</p>
              <p>
                {settings.model || t("tools.noModel")} ·{" "}
                {mode === "off"
                  ? t("tools.off")
                  : adapter || t("tools.unsupported")}
              </p>
            </div>
            <select
              aria-label={t("tools.webSearchProviderLabel")}
              value={mode}
              disabled={busy || disabled}
              onChange={(e) => void save({ native_search: e.target.value })}
            >
              {(["off", "auto", "native"] as const).map((key) => (
                <option key={key} value={key}>
                  {t("tools." + key)}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.capRow} data-settings-target="tools.dynamic">
            <div>
              <strong>{t("tools.dynamic")}</strong>
              <p>{t("tools.dynamicNote")}</p>
            </div>
            <select
              aria-label={t("tools.dynamic")}
              value={loadingMode}
              disabled={busy || disabled}
              onChange={(event) => {
                const value = event.target.value;
                void save({
                  dynamic_loading: value === "auto" ? null : value === "on",
                });
              }}
            >
              {(["auto", "on", "off"] as const).map((key) => (
                <option key={key} value={key}>
                  {t("tools." + key)}
                </option>
              ))}
            </select>
          </div>
          {TOOL_GROUPS.map((group) => {
            const members = tools.filter((tool) => toolGroup(tool) === group);
            if (
              !members.length ||
              ["runtime", "migration", "other"].includes(group) ||
              members.some(
                (tool) => tool.source_plugin_id || tool.requires_config,
              )
            )
              return null;
            const count = members.filter((tool) => tool.enabled).length;
            const label = t("tools.groups." + group);
            return (
              <div
                key={group}
                data-settings-target={"tools.groups." + group}
                className={styles.capRow}
              >
                <div>
                  <strong>{label}</strong>
                  <p>
                    {t("tools.enabledCount", {
                      enabled: count,
                      total: members.length,
                    })}{" "}
                    ·{" "}
                    {members
                      .map((tool) =>
                        t("tools.catalog." + tool.name + ".name", tool.name),
                      )
                      .join(" / ")}
                  </p>
                </div>
                <Switch
                  aria-label={label}
                  disabled={busy || disabled}
                  checked={count === members.length}
                  onChange={() =>
                    void save({
                      enabled_tools: Object.fromEntries(
                        members.map((tool) => [
                          tool.name,
                          count !== members.length,
                        ]),
                      ),
                    })
                  }
                />
              </div>
            );
          })}
          {routed && (
            <div className={styles.related}>
              <Link to="/settings/agent-config?tab=remeLightMemory">
                {t("tools.memorySettings")}
              </Link>
              <Link to="/settings/mcp">{t("nav.mcp")}</Link>
              <Link to="/settings/security">{t("nav.security")}</Link>
            </div>
          )}
        </>
      )}
    </div>
  );
}
