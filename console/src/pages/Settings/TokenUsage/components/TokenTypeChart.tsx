import { AppCard } from "../../../../components/ui/AppCard";
import type { TrendConfig } from "../hooks/trendChrome";
import { useTranslation } from "react-i18next";
import { SnapTrend } from "@/components/interaction/SnapTrend";
import styles from "../index.module.less";

interface TokenTypeChartProps {
  chartConfig: TrendConfig | null;
}

export function TokenTypeChart({ chartConfig }: TokenTypeChartProps) {
  const { t } = useTranslation();

  if (!chartConfig) return null;

  return (
    <AppCard
      className={styles.chartCard}
      title={
        <span className={styles.chartTitle}>
          {t("tokenUsage.tokenTypeChart", "Token Type Trend")}
        </span>
      }
    >
      <SnapTrend {...chartConfig} label={t("tokenUsage.date")} />
    </AppCard>
  );
}
