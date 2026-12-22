import { useMemo } from "react";
import styles from "./charts.module.less";

export interface PieSlice {
  label: string;
  value: number;
}

const PIE_COLORS = [
  "#1890ff",
  "#52c41a",
  "#faad14",
  "#f5222d",
  "#722ed1",
  "#13c2c2",
];

function polar(cx: number, cy: number, r: number, angle: number) {
  return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
}

/** Self-drawn donut chart with legend, replacing @ant-design/plots Pie. */
export function PieChart({
  data,
  height = 280,
  colors = PIE_COLORS,
}: {
  data: PieSlice[];
  height?: number;
  colors?: string[];
}) {
  const slices = useMemo(
    () => data.filter((d) => Number.isFinite(d.value) && d.value > 0),
    [data],
  );
  const total = slices.reduce((a, d) => a + d.value, 0);
  const size = Math.min(height, 220);
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size / 2 - 6;
  const rInner = rOuter * 0.62;
  let acc = -Math.PI / 2;
  return (
    <div>
      <svg
        viewBox={`0 0 ${size} ${size}`}
        width={size}
        height={size}
        role="img"
        aria-label={slices.map((s) => `${s.label}: ${s.value}`).join(", ")}
        style={{ display: "block", margin: "0 auto" }}
      >
        {slices.map((d, i) => {
          const frac = total > 0 ? d.value / total : 0;
          const start = acc;
          const end = acc + frac * Math.PI * 2;
          acc = end;
          const color = colors[i % colors.length]!;
          if (frac >= 1) {
            return (
              <circle key={d.label} cx={cx} cy={cy} r={rOuter} fill={color}>
                <title>{`${d.label}: ${d.value}`}</title>
              </circle>
            );
          }
          const p1 = polar(cx, cy, rOuter, start);
          const p2 = polar(cx, cy, rOuter, end);
          const p3 = polar(cx, cy, rInner, end);
          const p4 = polar(cx, cy, rInner, start);
          const large = frac > 0.5 ? 1 : 0;
          return (
            <path
              key={d.label}
              d={`M${p1.x},${p1.y} A${rOuter},${rOuter} 0 ${large} 1 ${p2.x},${p2.y} L${p3.x},${p3.y} A${rInner},${rInner} 0 ${large} 0 ${p4.x},${p4.y} Z`}
              fill={color}
            >
              <title>{`${d.label}: ${d.value}`}</title>
            </path>
          );
        })}
      </svg>
      <div className={styles.legend} style={{ justifyContent: "center" }}>
        {slices.map((d, i) => (
          <span key={d.label}>
            <i style={{ background: colors[i % colors.length] }} />
            {`${d.label}: ${d.value}`}
          </span>
        ))}
      </div>
    </div>
  );
}
