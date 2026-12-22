import { useMemo, useRef, useState } from "react";
import NumberFlow from "@number-flow/react";
import { useTheme } from "../../contexts/ThemeContext";
import { useTranslation } from "react-i18next";
import { TrendLine, type TrendPoint } from "../charts/TrendLine";
import styles from "./SnapTrend.module.less";

export interface SnapTrendDataPoint {
  date: string;
  value: number | null;
  [key: string]: unknown;
}

export interface SnapTrendProps {
  data: SnapTrendDataPoint[];
  /** Field holding the series name; defaults to "model". */
  seriesField?: string;
  seriesColors?: string[];
  height?: number;
  label: string;
  compact?: boolean;
  formatXLabel?: (date: string) => string;
  formatYLabel?: (value: number) => string;
}

const FALLBACK_COLORS = ["#818b95", "#478c87", "#c49c72", "#8e7b9c"];

export function SnapTrend({
  data,
  seriesField = "model",
  seriesColors,
  height,
  label,
  compact = false,
  formatXLabel,
  formatYLabel,
}: SnapTrendProps) {
  const { i18n } = useTranslation();
  const { isDark, previewTheme } = useTheme();
  const accent =
    (isDark ? previewTheme.dark?.accent : undefined) ??
    previewTheme.accent ??
    (isDark ? "#ff9d4d" : "#ff7f16");
  const colors = seriesColors ?? [accent, ...FALLBACK_COLORS];
  const [selected, setSelected] = useState<string>();
  const dates = useMemo(
    () => [...new Set(data.map((p) => p.date))].sort(),
    [data],
  );
  const date =
    selected && dates.includes(selected) ? selected : dates[dates.length - 1];
  const index = Math.max(0, dates.indexOf(date ?? ""));
  const selectedPoints = data.filter((p) => p.date === date);
  const lastSelected = useRef<string | undefined>(undefined);
  const select = (next: string) => {
    if (!next || lastSelected.current === next) return;
    lastSelected.current = next;
    setSelected(next);
  };
  const selectByIndex = (next: number) => {
    const value = dates[Math.max(0, Math.min(dates.length - 1, next))];
    if (value) select(value);
  };
  const points: TrendPoint[] = data.map((p) => ({
    date: p.date,
    series: String(p[seriesField] ?? label),
    value:
      typeof p.value === "number" && Number.isFinite(p.value) ? p.value : null,
  }));
  const plotHeight = height ?? (compact ? 210 : 300);
  return (
    <div className={`${styles.trend} ${compact ? styles.compact : ""}`}>
      <div className={styles.readout}>
        <time dateTime={date}>{date ?? "—"}</time>
        <div className={styles.values}>
          {selectedPoints.map((point) => (
            <span key={String(point[seriesField])}>
              <small>{String(point[seriesField] ?? label)}</small>
              {typeof point.value === "number" &&
              Number.isFinite(point.value) ? (
                <NumberFlow
                  value={point.value}
                  locales={compact ? "en" : i18n.language}
                  respectMotionPreference
                  format={{ notation: "compact", maximumFractionDigits: 1 }}
                  transformTiming={{ duration: 180, easing: "ease-out" }}
                />
              ) : (
                "—"
              )}
            </span>
          ))}
        </div>
      </div>
      <div className={styles.plot} data-vaul-no-drag>
        <TrendLine
          points={points}
          colors={colors}
          height={plotHeight}
          selectedDate={date}
          hideLegend
          formatXLabel={formatXLabel}
          formatYLabel={formatYLabel}
          onSelectDate={select}
        />
      </div>
      {dates.length > 1 && (
        <input
          className={styles.scrubber}
          type="range"
          min={0}
          max={dates.length - 1}
          step={1}
          value={index}
          aria-label={label}
          aria-valuetext={date}
          onChange={(event) => selectByIndex(Number(event.target.value))}
        />
      )}
    </div>
  );
}
