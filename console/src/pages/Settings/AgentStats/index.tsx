import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, Empty, Button } from "@agentscope-ai/design";
import { Spin, Tooltip } from "antd";
import { DatePicker } from "antd";
import type { Dayjs } from "dayjs";
import dayjs from "dayjs";
import { useTranslation } from "react-i18next";
import { BarChart, type BarSeries } from "../../../components/charts/BarChart";
import { PieChart } from "../../../components/charts/PieChart";
import api from "../../../api";
import type { AgentStatsSummary } from "../../../api/types/agentStats";
import { PageHeader } from "@/components/PageHeader";
import { useAppMessage } from "../../../hooks/useAppMessage";
import { formatCompact } from "../../../utils/formatNumber";
import { formatPercent } from "../../../utils/cacheUsage";
import { useAgentStore } from "../../../stores/agentStore";
import { getAgentDisplayName } from "../../../utils/agentDisplayName";
import { SummaryCard } from "./SummaryCard";
import styles from "./index.module.less";

type ChartDataItem = {
  date: string;
  chats: number;
  activeSessions: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  agentPromptTokens: number;
  agentCompletionTokens: number;
  agentCacheReadTokens: number;
  agentLlmCalls: number;
};

interface ColumnSeries {
  key: keyof ChartDataItem;
  label: string;
}

function formatDateLabel(dateStr: string, crossesYear: boolean): string {
  const date = dayjs(dateStr);
  return crossesYear ? date.format("YY/MM-DD") : date.format("MM-DD");
}

function readCssColor(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  return (
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() ||
    fallback
  );
}

function GroupedBarChart({
  chartData,
  series,
  colors,
  crossesYear,
  height = 150,
}: {
  chartData: ChartDataItem[];
  series: ColumnSeries[];
  colors: string[];
  crossesYear: boolean;
  height?: number;
}) {
  const categories = chartData.map((d) => d.date);
  const values = series.map((s) => chartData.map((d) => Number(d[s.key])));
  const barSeries: BarSeries[] = series.map((s, i) => ({
    label: s.label,
    color: colors[i % colors.length]!,
  }));
  return (
    <BarChart
      categories={categories}
      values={values}
      series={barSeries}
      height={height}
      formatXLabel={(date) => formatDateLabel(date, crossesYear)}
      formatYLabel={(v) => formatCompact(v)}
      formatValue={(v) => v.toLocaleString()}
    />
  );
}

function AgentStatsPage() {
  const { t } = useTranslation();
  const { message } = useAppMessage();
  const accentColor = readCssColor("--app-accent", "#ff7f16");
  const { selectedAgent, agents } = useAgentStore();
  const selectedAgentInfo = agents.find((a) => a.id === selectedAgent);
  const agentName = selectedAgentInfo
    ? getAgentDisplayName(selectedAgentInfo, t)
    : selectedAgent;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AgentStatsSummary | null>(null);
  const [startDate, setStartDate] = useState<Dayjs>(dayjs().subtract(7, "day"));
  const [endDate, setEndDate] = useState<Dayjs>(dayjs());

  const fetchData = useCallback(
    async (start: Dayjs, end: Dayjs) => {
      setLoading(true);
      setError(null);
      try {
        const summary = await api.getAgentStats({
          start_date: start.format("YYYY-MM-DD"),
          end_date: end.format("YYYY-MM-DD"),
        });
        setData(summary);
      } catch (e) {
        console.error("Failed to load agent statistics:", e);
        const msg = t("agentStats.loadFailed");
        message.error(msg);
        setError(msg);
        setData(null);
      } finally {
        setLoading(false);
      }
    },
    [message, t],
  );

  useEffect(() => {
    void fetchData(startDate, endDate);
  }, [selectedAgent, startDate, endDate, fetchData]);

  const handleDateChange = (dates: [Dayjs | null, Dayjs | null] | null) => {
    const newStart = dates?.[0] || startDate;
    const newEnd = dates?.[1] || endDate;
    if (dates?.[0]) setStartDate(newStart);
    if (dates?.[1]) setEndDate(newEnd);
  };

  const crossesYear = useMemo(
    () => startDate.year() !== endDate.year(),
    [startDate, endDate],
  );

  const chartData = useMemo(() => {
    if (!data?.by_date) return [];
    return data.by_date.map((d) => ({
      date: d.date,
      chats: d.chats,
      activeSessions: d.active_sessions,
      userMessages: d.user_messages,
      assistantMessages: d.assistant_messages,
      toolCalls: d.tool_calls,
      agentPromptTokens: d.agent_prompt_tokens ?? 0,
      agentCompletionTokens: d.agent_completion_tokens ?? 0,
      agentCacheReadTokens: d.agent_cache_read_tokens,
      agentLlmCalls: d.agent_llm_calls ?? 0,
    }));
  }, [data?.by_date]);

  const hasData =
    data &&
    ((data.total_active_sessions ?? 0) > 0 ||
      (data.total_messages ?? 0) > 0 ||
      (data.total_tool_calls ?? 0) > 0 ||
      (data.agent_llm_calls ?? 0) > 0);

  const messageSeries: ColumnSeries[] = [
    { key: "userMessages", label: t("agentStats.userMessages") },
    { key: "assistantMessages", label: t("agentStats.assistantMessages") },
  ];

  const chatSeries: ColumnSeries[] = [
    { key: "chats", label: t("agentStats.newSessions") },
    { key: "activeSessions", label: t("agentStats.activeSessions") },
  ];

  const agentTokenChart = useMemo(() => {
    const inputLabel = t("agentStats.totalInputTokens");
    const outputLabel = t("agentStats.completionTokens");
    const cacheHitLabel = t("tokenUsage.cacheRead");
    const categories = chartData.map((d) => d.date);
    const cacheHits: number[] = [];
    const inputRest: number[] = [];
    const outputs: number[] = [];
    for (const day of chartData) {
      const cacheHit = Math.min(
        Math.max(day.agentCacheReadTokens, 0),
        day.agentPromptTokens,
      );
      cacheHits.push(cacheHit);
      inputRest.push(Math.max(day.agentPromptTokens - cacheHit, 0));
      outputs.push(day.agentCompletionTokens);
    }
    const segmentColors: Record<string, string> = {
      [inputLabel]: "#b8b2c2",
      [cacheHitLabel]: "#0f9f8f",
      [outputLabel]: "#64748b",
    };
    const series: BarSeries[] = [
      { label: cacheHitLabel, segment: cacheHitLabel, color: "#0f9f8f" },
      { label: inputLabel, segment: inputLabel, color: "#b8b2c2" },
      { label: outputLabel, segment: outputLabel, color: "#64748b" },
    ];
    return {
      categories,
      values: [cacheHits, inputRest, outputs],
      series,
      segmentColors,
    };
  }, [chartData, t]);

  const llmToolSeries: ColumnSeries[] = [
    { key: "agentLlmCalls", label: t("agentStats.currentAgentLlmCalls") },
    { key: "toolCalls", label: t("agentStats.toolCalls") },
  ];

  const chatPieData = useMemo(() => {
    if (!data?.channel_stats?.length) return null;
    return data.channel_stats.map((item) => ({
      label: item.channel,
      value: Number(item.session_count),
    }));
  }, [data?.channel_stats]);

  const messagePieData = useMemo(() => {
    if (!data?.channel_stats?.length) return null;
    return data.channel_stats.map((item) => ({
      label: item.channel,
      value: Number(item.total_messages),
    }));
  }, [data?.channel_stats]);

  return (
    <div className={styles.page}>
      <PageHeader current={t("agentStats.title")} />
      <div className={styles.content}>
        {error && !data ? (
          <div className={styles.error}>
            <p>{error}</p>
            <Button
              type="primary"
              onClick={() => fetchData(startDate, endDate)}
            >
              {t("agentStats.retry")}
            </Button>
          </div>
        ) : loading && !data ? (
          <div className={styles.loading}>
            <Spin size="large" />
            <p>{t("common.loading")}</p>
          </div>
        ) : (
          <>
            <div className={styles.filters}>
              <DatePicker.RangePicker
                value={[startDate, endDate]}
                onChange={handleDateChange}
                className={styles.datePicker}
                disabled={loading}
                disabledDate={(current) =>
                  current && current.isAfter(dayjs(), "day")
                }
              />
              {loading && <Spin size="small" />}
            </div>

            {hasData ? (
              <>
                <div className={styles.currentAgentSectionTitle}>
                  {agentName}
                </div>
                <div className={styles.summaryCards}>
                  <SummaryCard
                    value={data.total_active_sessions}
                    label={t("agentStats.totalSessions")}
                    tooltip={t("agentStats.totalSessionsTooltip")}
                  />
                  <SummaryCard
                    value={data.total_messages}
                    label={t("agentStats.totalMessages")}
                    tooltip={t("agentStats.totalMessagesTooltip")}
                  />
                  <SummaryCard
                    value={data.agent_prompt_tokens ?? 0}
                    label={t("agentStats.promptTokens")}
                    tooltip={t("agentStats.currentAgentPromptTokensTooltip")}
                  />
                  <SummaryCard
                    value={data.agent_cache_hit_rate}
                    label={t("tokenUsage.cacheHitRate")}
                    tooltip={t("agentStats.currentAgentCacheHitRateTooltip")}
                    formatValue={(value) => formatPercent(value ?? null)}
                  />
                  <SummaryCard
                    value={data.agent_completion_tokens ?? 0}
                    label={t("agentStats.completionTokens")}
                    tooltip={t(
                      "agentStats.currentAgentCompletionTokensTooltip",
                    )}
                  />
                  <SummaryCard
                    value={data.agent_llm_calls ?? 0}
                    label={t("agentStats.currentAgentLlmCalls")}
                    tooltip={t("agentStats.currentAgentLlmCallsTooltip")}
                  />
                  <SummaryCard
                    value={data.total_tool_calls}
                    label={t("agentStats.toolCalls")}
                    tooltip={t("agentStats.toolCallsTooltip")}
                  />
                </div>

                <div className={styles.trendRow}>
                  <Card
                    className={styles.chartCard}
                    title={
                      <Tooltip
                        title={t("agentStats.messageTrendTooltip")}
                        placement="bottom"
                      >
                        <span className={styles.chartTitle}>
                          {t("agentStats.messageTrend")}
                        </span>
                      </Tooltip>
                    }
                  >
                    <div className={styles.chartContainerShort}>
                      <GroupedBarChart
                        chartData={chartData}
                        series={messageSeries}
                        colors={["#3b82f6", "#f97316"]}
                        crossesYear={crossesYear}
                      />
                    </div>
                  </Card>

                  <Card
                    className={styles.chartCard}
                    title={
                      <Tooltip
                        title={t("agentStats.sessionTrendTooltip")}
                        placement="bottom"
                      >
                        <span className={styles.chartTitle}>
                          {t("agentStats.sessionTrend")}
                        </span>
                      </Tooltip>
                    }
                  >
                    <div className={styles.chartContainerShort}>
                      <GroupedBarChart
                        chartData={chartData}
                        series={chatSeries}
                        colors={[accentColor, "#3b82f6"]}
                        crossesYear={crossesYear}
                      />
                    </div>
                  </Card>

                  <Card
                    className={styles.chartCard}
                    title={
                      <Tooltip
                        title={t("agentStats.currentAgentTokenTrendTooltip")}
                        placement="bottom"
                      >
                        <span className={styles.chartTitle}>
                          {t("agentStats.tokenTrend")}
                        </span>
                      </Tooltip>
                    }
                  >
                    <div className={styles.chartContainerShort}>
                      <BarChart
                        categories={agentTokenChart.categories}
                        values={agentTokenChart.values}
                        series={agentTokenChart.series}
                        segmentColors={agentTokenChart.segmentColors}
                        stacked
                        height={150}
                        formatXLabel={(date) =>
                          formatDateLabel(date, crossesYear)
                        }
                        formatYLabel={(v) => formatCompact(v)}
                        formatValue={(v) => formatCompact(v)}
                      />
                    </div>
                  </Card>

                  <Card
                    className={styles.chartCard}
                    title={
                      <Tooltip
                        title={t("agentStats.llmAndToolTrendTooltip")}
                        placement="bottom"
                      >
                        <span className={styles.chartTitle}>
                          {t("agentStats.llmAndToolTrend")}
                        </span>
                      </Tooltip>
                    }
                  >
                    <div className={styles.chartContainerShort}>
                      <GroupedBarChart
                        chartData={chartData}
                        series={llmToolSeries}
                        colors={["#ec4899", "#14b8a6"]}
                        crossesYear={crossesYear}
                      />
                    </div>
                  </Card>
                </div>

                {(chatPieData || messagePieData) && (
                  <div className={styles.pieChartsRow}>
                    {chatPieData && (
                      <Card
                        className={styles.chartCard}
                        title={
                          <Tooltip
                            title={t("agentStats.sessionsByChannelTooltip")}
                            placement="bottom"
                          >
                            <span className={styles.chartTitle}>
                              {t("agentStats.sessionsByChannel")}
                            </span>
                          </Tooltip>
                        }
                      >
                        <div className={styles.pieChartContainer}>
                          <PieChart data={chatPieData} height={280} />
                        </div>
                      </Card>
                    )}

                    {messagePieData && (
                      <Card
                        className={styles.chartCard}
                        title={
                          <Tooltip
                            title={t("agentStats.messagesByChannelTooltip")}
                            placement="bottom"
                          >
                            <span className={styles.chartTitle}>
                              {t("agentStats.messagesByChannel")}
                            </span>
                          </Tooltip>
                        }
                      >
                        <div className={styles.pieChartContainer}>
                          <PieChart data={messagePieData} height={280} />
                        </div>
                      </Card>
                    )}
                  </div>
                )}
              </>
            ) : (
              <Empty
                description={t("agentStats.noData")}
                style={{ marginTop: 48 }}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default AgentStatsPage;
