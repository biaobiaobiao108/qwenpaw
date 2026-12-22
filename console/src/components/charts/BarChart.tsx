import { useMemo } from "react";
import { usePlotSize } from "./usePlotSize";
import styles from "./charts.module.less";

export interface BarSeries {
  /** Legend/label for this series. */
  label: string;
  /** Segment name used for stack coloring when stacked. */
  segment?: string;
  color: string;
}

export interface BarChartProps {
  categories: string[];
  /** values[seriesIndex][categoryIndex]; null/undefined renders nothing. */
  values: (number | null | undefined)[][];
  series: BarSeries[];
  height?: number;
  /** Stack series within each category (colors come from segmentColors if set). */
  stacked?: boolean;
  segmentColors?: Record<string, string>;
  formatXLabel?: (category: string) => string;
  formatYLabel?: (value: number) => string;
  formatValue?: (value: number) => string;
}

function niceMax(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const norm = max / pow;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * pow;
}

/**
 * Self-drawn grouped/stacked bar chart (SVG), replacing
 * @ant-design/plots Column in this codebase.
 */
export function BarChart({
  categories,
  values,
  series,
  height = 240,
  stacked = false,
  segmentColors,
  formatXLabel,
  formatYLabel,
  formatValue,
}: BarChartProps) {
  const { ref, width } = usePlotSize();
  const yMax = useMemo(() => {
    let max = 0;
    categories.forEach((_, ci) => {
      let sum = 0;
      let peak = 0;
      for (const row of values) {
        const v = row[ci] ?? 0;
        sum += v;
        peak = Math.max(peak, v);
      }
      max = Math.max(max, stacked ? sum : peak);
    });
    return niceMax(max);
  }, [categories, values, stacked]);

  const padL = 44;
  const padR = 12;
  const padT = 10;
  const padB = 44;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);
  const y = (v: number) => padT + plotH - (v / yMax) * plotH;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
  const groupW = categories.length ? plotW / categories.length : plotW;
  const barW = stacked
    ? Math.max(2, Math.min(28, groupW * 0.55))
    : Math.max(2, Math.min(24, (groupW * 0.7) / Math.max(1, series.length)));
  const xStep = Math.max(1, Math.ceil(categories.length / 8));

  const bars: React.ReactNode[] = [];
  categories.forEach((cat, ci) => {
    const groupX = padL + ci * groupW;
    if (stacked) {
      let acc = 0;
      const x0 = groupX + (groupW - barW) / 2;
      series.forEach((s, si) => {
        const v = values[si]?.[ci] ?? 0;
        if (v <= 0) return;
        const h = (v / yMax) * plotH;
        const color = segmentColors?.[s.segment ?? s.label] ?? s.color;
        bars.push(
          <rect
            key={`${si}-${ci}`}
            x={x0}
            y={padT + plotH - acc - h}
            width={barW}
            height={h}
            rx={2}
            fill={color}
          >
            <title>{`${cat} · ${s.segment ?? s.label}: ${formatValue ? formatValue(v) : v}`}</title>
          </rect>,
        );
        acc += h;
      });
    } else {
      const totalW = barW * series.length;
      series.forEach((s, si) => {
        const v = values[si]?.[ci] ?? 0;
        if (v <= 0) return;
        const h = (v / yMax) * plotH;
        bars.push(
          <rect
            key={`${si}-${ci}`}
            x={groupX + (groupW - totalW) / 2 + si * barW}
            y={padT + plotH - h}
            width={Math.max(1, barW - 2)}
            height={h}
            rx={2}
            fill={s.color}
          >
            <title>{`${cat} · ${s.label}: ${formatValue ? formatValue(v) : v}`}</title>
          </rect>,
        );
      });
    }
  });

  return (
    <div>
      <div ref={ref}>
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={series.map((s) => s.label).join(", ")}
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
          {bars}
          {categories.map((cat, i) =>
            i % xStep === 0 ? (
              <text
                key={cat}
                x={padL + i * groupW + groupW / 2}
                y={height - 24}
                textAnchor="middle"
                className={styles.axisLabel}
              >
                {formatXLabel ? formatXLabel(cat) : cat}
              </text>
            ) : null,
          )}
        </svg>
      </div>
      {series.length > 1 && (
        <div className={styles.legend}>
          {series.map((s, si) => (
            <span key={si}>
              <i
                style={{
                  background: segmentColors?.[s.segment ?? s.label] ?? s.color,
                }}
              />
              {s.segment ?? s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
