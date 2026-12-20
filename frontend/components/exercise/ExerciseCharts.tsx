"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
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

export interface ExerciseBarDatum {
  key: string;
  label: string;
  value: number;
  colorToken?: `--color-${string}`;
}

export interface ExerciseLineSeries {
  key: string;
  label: string;
  token: `--color-${string}`;
  dashed?: boolean;
}

export interface ExerciseLineDatum {
  label: string;
  [series: string]: string | number | null;
}

/** Horizontal-friendly bar chart built on the Dashboard Recharts stack
 * (`chartTheme` tokens + frame). Every color comes from a theme token. */
export function ExerciseBarChart({
  data,
  ariaLabel,
  emptyTitle,
  emptyHint,
  seriesLabel,
  animate = true,
  height = 240,
  valueSuffix = "",
}: {
  data: ExerciseBarDatum[];
  ariaLabel: string;
  emptyTitle: string;
  emptyHint?: string;
  seriesLabel: string;
  animate?: boolean;
  height?: number;
  valueSuffix?: string;
}) {
  const { ref: chartRef, width } = useContainerWidth(340);
  if (!data || data.length === 0) {
    return <EmptyState title={emptyTitle} hint={emptyHint} />;
  }
  const angled = data.length > 5;
  return (
    <div
      ref={chartRef}
      className="w-full overflow-x-auto rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-signal"
      tabIndex={0}
      role="img"
      aria-label={ariaLabel}
    >
      <BarChart
        width={width}
        height={height}
        data={data}
        margin={{ top: 8, right: 8, bottom: angled ? 26 : 0, left: 0 }}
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
          interval={0}
          angle={angled ? -25 : 0}
          textAnchor={angled ? "end" : "middle"}
          height={angled ? 66 : 30}
        />
        <YAxis
          tick={chartTick()}
          tickLine={false}
          axisLine={false}
          width={42}
          allowDecimals={false}
        />
        <Tooltip
          contentStyle={chartTooltipStyle()}
          formatter={(value) => [
            `${String(value)}${valueSuffix ? ` ${valueSuffix}` : ""}`,
            seriesLabel,
          ]}
        />
        <Bar
          dataKey="value"
          name={seriesLabel}
          radius={[4, 4, 0, 0]}
          isAnimationActive={animate}
        >
          {data.map((entry) => (
            <Cell
              key={entry.key}
              fill={chartTok(entry.colorToken ?? "--color-signal")}
            />
          ))}
        </Bar>
      </BarChart>
    </div>
  );
}

/** Multi-series line chart for progression and effort trends. */
export function ExerciseLineChart({
  data,
  series,
  ariaLabel,
  emptyTitle,
  emptyHint,
  animate = true,
  height = 240,
  yDomain,
  formatValue,
  showDots = true,
}: {
  data: ExerciseLineDatum[];
  series: ExerciseLineSeries[];
  ariaLabel: string;
  emptyTitle: string;
  emptyHint?: string;
  animate?: boolean;
  height?: number;
  yDomain?: [number, number];
  formatValue?: (value: number) => string;
  showDots?: boolean;
}) {
  const { ref: chartRef, width } = useContainerWidth(340);
  if (!data || data.length === 0 || series.length === 0) {
    return <EmptyState title={emptyTitle} hint={emptyHint} />;
  }
  const format = (value: number): string =>
    formatValue ? formatValue(value) : String(value);
  return (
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
        data={data}
        margin={{ top: 8, right: 10, bottom: 0, left: 0 }}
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
          width={42}
          domain={yDomain ?? ["auto", "auto"]}
          tickFormatter={(value) => format(Number(value))}
        />
        <Tooltip
          contentStyle={chartTooltipStyle()}
          formatter={(value, name) => [format(Number(value)), String(name)]}
        />
        {series.map((line) => (
          <Line
            key={line.key}
            type="monotone"
            dataKey={line.key}
            name={line.label}
            stroke={chartTok(line.token)}
            strokeWidth={2}
            dot={showDots && data.length <= 12 ? { r: 3 } : false}
            activeDot={{ r: 4 }}
            strokeDasharray={line.dashed ? "5 3" : undefined}
            connectNulls={false}
            isAnimationActive={animate}
          />
        ))}
      </LineChart>
    </div>
  );
}
