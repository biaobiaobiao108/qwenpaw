import { useMemo, useRef } from "react";
import { usePlotSize } from "./usePlotSize";
import styles from "./charts.module.less";

export interface TrendPoint {
  date: string;
  series: string;
  value: number | null;
}

export interface TrendLineProps {
  points: TrendPoint[];
  colors?: string[];
  height?: number;
  selectedDate?: string;
  /** Hide the legend row (SnapTrend shows series in its readout). */
  hideLegend?: boolean;
  formatXLabel?: (date: string) => string;
  formatYLabel?: (value: number) => string;
  onSelectDate?: (date: string) => void;
}

const DEFAULT_SERIES_COLORS = [
  "var(--app-accent)",
  "#818b95",
  "#478c87",
  "#c49c72",
  "#8e7b9c",
  "#5b8def",
  "#d45d5d",
  "#7a9e43",
];

function colorFor(index: number, colors?: string[]): string {
  if (colors && colors.length > 0) return colors[index % colors.length]!;
  return DEFAULT_SERIES_COLORS[index % DEFAULT_SERIES_COLORS.length]!;
}

function niceMax(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const norm = max / pow;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Self-drawn multi-series line chart (SVG). Replaces @ant-design/plots
 * in this codebase: the Bun production bundle corrupted that
 * package's CJS pdfast dependency (`But is not defined` crashed the
 * token-usage and agent-stats pages in real browsers).
 */
export function TrendLine({
  points,
  colors,
  height = 300,
  selectedDate,
  hideLegend = false,
  formatXLabel,
  formatYLabel,
  onSelectDate,
}: TrendLineProps) {
  const { ref, width } = usePlotSize();
  const activePointer = useRef<number | null>(null);
  const model = useMemo(() => {
    const dates = [...new Set(points.map((p) => p.date))].sort();
    const seriesNames: string[] = [];
    for (const p of points)
      if (!seriesNames.includes(p.series)) seriesNames.push(p.series);
    const bySeries = seriesNames.map((name) =>
      dates.map((date) => {
        const hit = points.find((p) => p.series === name && p.date === date);
        return hit && Number.isFinite(hit.value) ? (hit.value as number) : null;
      }),
    );
    let max = 0;
    for (const s of bySeries)
      for (const v of s) if (v !== null && v > max) max = v;
    return { dates, seriesNames, bySeries, yMax: niceMax(max) };
  }, [points]);

  const padL = 44;
  const padR = 16;
  const padT = 12;
  const padB = 28;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);
  const x = (i: number) =>
    padL +
    (model.dates.length <= 1
      ? plotW / 2
      : (i * plotW) / (model.dates.length - 1));
  const y = (v: number) => padT + plotH - (v / model.yMax) * plotH;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * model.yMax);
  const xStep = Math.max(1, Math.ceil(model.dates.length / 8));
  const selectedIndex = selectedDate ? model.dates.indexOf(selectedDate) : -1;

  const pathFor = (values: (number | null)[]) => {
    let d = "";
    let pen = false;
    values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };

  const handlePointer = (clientX: number, target: HTMLDivElement) => {
    if (!onSelectDate || model.dates.length === 0) return;
    const rect = target.getBoundingClientRect();
    const ratio = (clientX - rect.left - padL) / plotW;
    const index = Math.round(ratio * (model.dates.length - 1));
    const date =
      model.dates[Math.max(0, Math.min(model.dates.length - 1, index))];
    if (date) onSelectDate(date);
  };

  return (
    <div>
      <div
        ref={ref}
        className={styles.plot}
        data-testid="plot"
        onPointerDown={(e) => {
          if (!e.isPrimary) return;
          if (e.pointerType !== "mouse") activePointer.current = e.pointerId;
          handlePointer(e.clientX, e.currentTarget);
        }}
        onPointerMove={(e) => {
          if (
            e.pointerType !== "mouse" &&
            activePointer.current !== e.pointerId
          )
            return;
          handlePointer(e.clientX, e.currentTarget);
        }}
        onPointerUp={(e) => {
          if (activePointer.current === e.pointerId)
            activePointer.current = null;
        }}
        onPointerCancel={(e) => {
          if (activePointer.current === e.pointerId)
            activePointer.current = null;
        }}
      >
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={model.seriesNames.join(", ")}
        >
          {yTicks.map((t) => (
            <g key={t}>
              <line
                x1={padL}
                x2={width - padR}
                y1={y(t)}
                y2={y(t)}
                className={styles.grid}
              />
              <text
                x={padL - 6}
                y={y(t) + 4}
                textAnchor="end"
                className={styles.axisLabel}
              >
                {formatYLabel ? formatYLabel(t) : String(Math.round(t))}
              </text>
            </g>
          ))}
          {model.dates.map((date, i) =>
            i % xStep === 0 ? (
              <text
                key={date}
                x={x(i)}
                y={height - 8}
                textAnchor="middle"
                className={styles.axisLabel}
              >
                {formatXLabel ? formatXLabel(date) : date.slice(5)}
              </text>
            ) : null,
          )}
          {model.bySeries.map((values, si) => (
            <path
              key={model.seriesNames[si]}
              d={pathFor(values)}
              fill="none"
              stroke={colorFor(si, colors)}
              strokeWidth={2.5}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {selectedIndex >= 0 && (
            <g>
              <line
                x1={x(selectedIndex)}
                x2={x(selectedIndex)}
                y1={padT}
                y2={padT + plotH}
                className={styles.crosshair}
              />
              {model.bySeries.map((values, si) => {
                const v = values[selectedIndex];
                return v === null || v === undefined ? null : (
                  <circle
                    key={model.seriesNames[si]}
                    cx={x(selectedIndex)}
                    cy={y(v)}
                    r={4}
                    fill={colorFor(si, colors)}
                    stroke="var(--app-surface)"
                    strokeWidth={2}
                  />
                );
              })}
            </g>
          )}
        </svg>
      </div>
      {!hideLegend && model.seriesNames.length > 1 && (
        <div className={styles.legend}>
          {model.seriesNames.map((name, i) => (
            <span key={name}>
              <i style={{ background: colorFor(i, colors) }} />
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
