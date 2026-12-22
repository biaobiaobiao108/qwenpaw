import { useMemo } from "react";
import { type Dayjs } from "dayjs";
import { trendChrome, type TrendConfig } from "./trendChrome";

interface UseModelTrendConfigProps {
  byDateModel: Record<
    string,
    Record<
      string,
      {
        model: string;
        provider_id: string;
        prompt_tokens: number;
        completion_tokens: number;
        call_count: number;
      }
    >
  > | null;
  startDate: Dayjs;
  endDate: Dayjs;
}

export function useModelTrendConfig({
  byDateModel,
  startDate,
  endDate,
}: UseModelTrendConfigProps): TrendConfig | null {
  return useMemo(() => {
    if (!byDateModel || Object.keys(byDateModel).length === 0) return null;

    const allModelKeys = new Set<string>();
    Object.values(byDateModel).forEach((modelMap) => {
      Object.keys(modelMap).forEach((key) => allModelKeys.add(key));
    });

    const allDates: string[] = [];
    let current = startDate.clone();
    while (current.isBefore(endDate) || current.isSame(endDate, "day")) {
      allDates.push(current.format("YYYY-MM-DD"));
      current = current.add(1, "day");
    }

    const chartData: Array<{
      date: string;
      model: string;
      value: number;
    }> = [];

    allDates.forEach((date) => {
      const dayData = byDateModel[date] || {};
      allModelKeys.forEach((modelKey) => {
        chartData.push({
          date,
          model: modelKey,
          value: dayData[modelKey]?.prompt_tokens || 0,
        });
      });
    });

    return {
      data: chartData,
      ...trendChrome({
        startDate,
        endDate,
        seriesField: "model",
      }),
    };
  }, [byDateModel, startDate, endDate]);
}
