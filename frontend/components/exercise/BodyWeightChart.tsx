"use client";

import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import EmptyState from "@/components/ui/EmptyState";
import {
  chartTick,
  chartTok,
  chartTooltipStyle,
} from "@/components/ui/chartTheme";
import { useContainerWidth } from "@/components/ui/useContainerWidth";
import type { BodyWeightChartPoint } from "@/lib/exercise/body";
import { t } from "@/lib/i18n";

let chartNumberFormatter: Intl.NumberFormat | null = null;

function formatChartNumber(value: number): string {
  chartNumberFormatter ??= new Intl.NumberFormat("es-CO", {
    maximumFractionDigits: 2,
  });
  return chartNumberFormatter.format(value);
}

/**
 * Weight history chart: measured weight, backend 7-day moving average and a
 * dashed target-weight reference line when the user configured one. Colors
 * come from shared chart tokens, the plot is responsive, arrows/tooltips/axes
 * are in Spanish and animation respects reduced motion via `animate`.
 */
export default function BodyWeightChart({
  points,
  targetWeight,
  ariaLabel,
  animate = true,
  height = 260,
}: {
  points: BodyWeightChartPoint[];
  targetWeight: number | null;
  ariaLabel: string;
  animate?: boolean;
  height?: number;
}) {
  const { ref: chartRef, width } = useContainerWidth(340);
  if (!points || points.length === 0) {
    return (
      <EmptyState
        title={t("exercise.body.chartEmptyTitle")}
        hint={t("exercise.body.chartEmptyHint")}
      />
    );
  }
  const target =
    typeof targetWeight === "number" &&
    Number.isFinite(targetWeight) &&
    targetWeight > 0
      ? targetWeight
      : null;
  return (
    <div className="flex flex-col gap-3">
      <div
        ref={chartRef}
        className="w-full overflow-x-auto rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-signal"
        tabIndex={0}
        role="img"
        aria-label={ariaLabel}
      >
        <LineChart
          width={width}
          height={height}
          data={points}
          margin={{ top: 12, right: 14, bottom: 0, left: 0 }}
        >
          <CartesianGrid
            stroke={chartTok("--color-hull")}
            strokeDasharray="3 3"
            vertical={false}
          />
          <XAxis
            dataKey="label"
            tick={chartTick()}
            tickLine={false}
            axisLine={{ stroke: chartTok("--color-hull") }}
          />
          <YAxis
            tick={chartTick()}
            tickLine={false}
            axisLine={false}
            width={54}
            domain={["auto", "auto"]}
            tickFormatter={(value) => formatChartNumber(Number(value))}
            label={{
              value: t("exercise.body.chartAxisWeight"),
              angle: -90,
              position: "insideLeft",
              style: {
                fill: chartTok("--color-instrument"),
                fontSize: 11,
              },
            }}
          />
          <Tooltip
            contentStyle={chartTooltipStyle()}
            formatter={(value, name) => [
              t("exercise.body.chartTooltipKg", {
                value: formatChartNumber(Number(value)),
              }),
              String(name),
            ]}
          />
          {target !== null ? (
            <ReferenceLine
              y={target}
              stroke={chartTok("--color-flow")}
              strokeDasharray="4 4"
              ifOverflow="extendDomain"
              label={{
                value: t("exercise.body.chartTargetLabel", {
                  value: formatChartNumber(target),
                }),
                position: "insideTopRight",
                fill: chartTok("--color-flow-soft"),
                fontSize: 11,
              }}
            />
          ) : null}
          <Line
            type="monotone"
            dataKey="weight"
            name={t("exercise.body.chartSeriesWeight")}
            stroke={chartTok("--color-signal")}
            strokeWidth={2}
            dot={points.length <= 14 ? { r: 3 } : false}
            activeDot={{ r: 4 }}
            isAnimationActive={animate}
          />
          <Line
            type="monotone"
            dataKey="movingAverage"
            name={t("exercise.body.chartSeriesAverage")}
            stroke={chartTok("--color-violet")}
            strokeWidth={2}
            strokeDasharray="5 3"
            dot={false}
            activeDot={{ r: 4 }}
            connectNulls={false}
            isAnimationActive={animate}
          />
        </LineChart>
      </div>
      <ul
        aria-label={t("exercise.body.chartLegendLabel")}
        className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted"
      >
        <li className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="h-1.5 w-3 rounded-full"
            style={{ backgroundColor: chartTok("--color-signal") }}
          />
          {t("exercise.body.chartSeriesWeight")}
        </li>
        <li className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="h-1.5 w-3 rounded-full"
            style={{ backgroundColor: chartTok("--color-violet") }}
          />
          {t("exercise.body.chartSeriesAverage")}
        </li>
        {target !== null ? (
          <li className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-1.5 w-3 rounded-full"
              style={{ backgroundColor: chartTok("--color-flow") }}
            />
            {t("exercise.body.chartSeriesTarget")}
          </li>
        ) : null}
      </ul>
    </div>
  );
}
