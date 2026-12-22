import dayjs, { type Dayjs } from "dayjs";
import { formatCompact } from "../../../../utils/formatNumber";
import type { SnapTrendDataPoint } from "../../../../components/interaction/SnapTrend";

export interface TrendChromeOptions {
  startDate: Dayjs;
  endDate: Dayjs;
  seriesField: string;
  colors?: string[];
}

/**
 * Shared chrome for SnapTrend configs: series field, optional palette,
 * height, and axis label formatters. The x formatter switches to a
 * year-prefixed form when the range crosses a year boundary.
 */
export function trendChrome({
  startDate,
  endDate,
  seriesField,
  colors,
}: TrendChromeOptions) {
  const crossesYear = startDate.year() !== endDate.year();
  return {
    seriesField,
    ...(colors ? { seriesColors: [...colors] } : {}),
    height: 300,
    formatXLabel: (date: string) =>
      dayjs(date).format(crossesYear ? "YY/MM-DD" : "MM-DD"),
    formatYLabel: (value: number) => formatCompact(value),
  };
}

export type TrendConfig = {
  data: SnapTrendDataPoint[];
} & ReturnType<typeof trendChrome>;
