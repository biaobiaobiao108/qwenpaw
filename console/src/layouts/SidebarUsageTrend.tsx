import { memo } from "react";
import { SnapTrend } from "../components/interaction/SnapTrend";

/** Lazy sidebar detail boundary: instantiate the chart only when opened. */
function SidebarUsageTrend({
  points,
  label,
  mobile,
}: {
  points: { date: string; value: number; model: string }[];
  label: string;
  mobile: boolean;
}) {
  return (
    <SnapTrend
      label={label}
      compact
      data={points}
      seriesField="model"
      height={mobile ? 190 : 230}
      formatXLabel={(value: string) => value.slice(5).replace("-", "/")}
    />
  );
}

export default memo(SidebarUsageTrend);
