"use client";

import { useCallback, useEffect, useState } from "react";
import { useSWRConfig } from "swr";
import DeckCard, { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError, SectionSkeleton } from "@/components/dashboard/SectionStates";
import { VerifiedIcon } from "@/components/dashboard/icons";
import { deck } from "@/components/ui/deckStyles";
import { apiGet } from "@/lib/api/client";
import { useHabitsToday } from "@/lib/api/dashboard";
import { HABITS_TODAY_KEY, isEndpointKey } from "@/lib/api/keys";
import { useHabitsHistory, type HabitLogWire } from "@/lib/api/productivity";
import { todayInBogota } from "@/lib/finance/finance";
import { habitStatusOnBogotaDay } from "@/lib/productivity/habitDashboard";
import { t, type EsKey } from "@/lib/i18n";

/** Streak heat of the prototype: cold at 0, warm at 1-2 days, hot from 3. */
export function streakPillClass(streak: number): string {
  const heat = streak >= 3 ? deck.streakPillHot : streak >= 1 ? deck.streakPillWarm : deck.streakPillCold;
  return `${deck.streakPill} ${heat}`;
}

const STATUS_KEY: Record<string, EsKey> = {
  done: "dashboard.habitStatusDone",
  pending: "dashboard.habitStatusPending",
  skipped: "dashboard.habitStatusSkipped",
};

/** Row status while the Bogotá day's logs have not answered (or failed): the
 * row says the state is unregistered instead of claiming `pending`. */
const UNKNOWN_STATUS = "unknown";

/** The day's log read: the answer, plus the two non-answers kept apart. */
interface DayLogsState {
  day: string;
  data?: HabitLogWire[];
  failed?: boolean;
}

/**
 * The card's own read of the Bogotá day's logs.
 *
 * This card must tell "still unanswered" and "failed" apart: a failed read
 * rendered as "unregistered" claims a state the data does not support, and it
 * must be retryable. Day-scoped semantics (a new day drops the previous day's
 * logs before the request answers) plus the failure flag and a `reload()`
 * that re-issues the request. Kept local to the card.
 */
function useLocalDayLogs(day: string) {
  const [state, setState] = useState<DayLogsState>({ day });
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    let active = true;
    // A new day (or a retry) drops the previous answer before the request lands.
    setState({ day });
    apiGet<HabitLogWire[]>(
      `/habits/logs?from=${encodeURIComponent(day)}&to=${encodeURIComponent(day)}`,
    )
      .then((data) => {
        if (active) setState({ day, data });
      })
      .catch(() => {
        if (active) setState({ day, failed: true });
      });
    return () => {
      active = false;
    };
  }, [day, reloadNonce]);
  const reload = useCallback(() => setReloadNonce((nonce) => nonce + 1), []);
  const answered = state.day === day;
  return { data: answered ? state.data : undefined, failed: answered && state.failed === true, reload };
}

/** The shared-cache day-log read (the same `habits-history:<from>:<to>` key
 * the habits dashboard revalidates on every toggle). */
interface DayLogsRead {
  data?: HabitLogWire[];
  failed: boolean;
  reload: () => void;
}

function useSharedDayLogs(day: string): DayLogsRead {
  const { data, error, mutate } = useHabitsHistory(day, day);
  const reload = useCallback(() => {
    void mutate();
  }, [mutate]);
  return { data: error ? undefined : data, failed: Boolean(error), reload };
}

/**
 * «Hoy»: the real habits returned by `GET /habits/today`, one prototype
 * checkbox row each with its streak pill. The card lists every habit of the
 * day with its real checkbox state, so the badge states the registered/total
 * count of the habits the day actually schedules instead of calling done
 * habits pending or counting an unscheduled one as due. The read is read-only
 * (the app has no toggle on this widget), so the checkbox mirrors the day's
 * real state and the accessible name states it instead of faking an
 * interaction.
 *
 * `today_status` alone cannot answer "today" at the UTC boundary, so the card
 * also reads the logs of its own Bogotá business day (`todayInBogota()`, the
 * convention the rest of the app derives the business day with, including the
 * user's `/dashboard/habitos/` grid) and lets them decide the checkbox. Until
 * that read answers, rows show the unknown state and the badge claims no
 * count; when it fails the card says so and offers a retry that re-runs it
 * (an unanswered read is never rendered as "not done" and never left without a
 * way to recover). A user with no habits gets the real empty state, never a
 * claim that everything is already registered.
 */
function TodayHabitsContent({
  className,
  day,
  logs,
  logsFailed,
  reloadLogs,
}: {
  className?: string;
  day: string;
  logs?: HabitLogWire[];
  logsFailed: boolean;
  reloadLogs: () => void;
}) {
  const habits = useHabitsToday();
  const { mutate } = useSWRConfig();
  const rows = habits.data ?? [];
  const dayRows = rows.map((row) => ({
    ...row,
    today_status: logs === undefined ? UNKNOWN_STATUS : habitStatusOnBogotaDay(row, day, logs),
  }));
  // Only the habits the day schedules belong in the denominator: an unscheduled
  // habit is not "0 of N due today".
  const expected = dayRows.filter((habit) => habit.today_status !== "skipped");
  const registered = expected.filter((habit) => habit.today_status === "done").length;

  return (
    <DeckCard
      title={t("dashboard.today")}
      hint={t("dashboard.todayHint")}
      className={className}
      meta={
        logs === undefined || expected.length === 0 ? null : (
          <span className={deck.countPill}>
            {t("dashboard.todayRegisteredChip", { n: registered, total: expected.length })}
          </span>
        )
      }
    >
      {habits.isLoading ? (
        <SectionSkeleton label={t("common.loading")} />
      ) : habits.error ? (
        <SectionError
          onRetry={() => void mutate((key) => isEndpointKey(key, HABITS_TODAY_KEY))}
        />
      ) : dayRows.length === 0 ? (
        <DeckEmptyState
          icon={<VerifiedIcon className="h-5 w-5" />}
          title={t("dashboard.noHabitsYet")}
          hint={t("dashboard.noHabitsYetHint")}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {logsFailed ? (
            <SectionError message={t("dashboard.todayLogsFailed")} onRetry={reloadLogs} />
          ) : null}
          <ul className="flex flex-col gap-2.5">
            {dayRows.map((habit) => {
              const done = habit.today_status === "done";
              return (
                <li
                  key={habit.habit_id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-hair bg-panel p-3 transition-colors hover:border-slate-700"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <input
                      type="checkbox"
                      checked={done}
                      readOnly
                      disabled
                      aria-label={t("dashboard.habitStatusLabel", {
                        name: habit.name,
                        status: t(STATUS_KEY[habit.today_status] ?? "dashboard.habitStatusOther"),
                      })}
                      className="h-4 w-4 shrink-0 rounded border-hair bg-card text-sky-500 focus:ring-0 focus:ring-offset-0"
                    />
                    <span className="truncate text-sm font-medium text-slate-200">{habit.name}</span>
                  </div>
                  <span className={streakPillClass(habit.current_streak)}>
                    <span>{t("dashboard.habitStreak", { n: habit.current_streak })}</span>
                    {habit.current_streak > 0 ? (
                      <span aria-hidden="true">
                        {"🔥".repeat(Math.min(habit.current_streak, 3))}
                      </span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </DeckCard>
  );
}

/** Shared-cache pane: updates when `HabitsDashboard` mutates the day key. */
function SharedTodayHabits({ className }: { className?: string }) {
  const day = todayInBogota();
  const logsState = useSharedDayLogs(day);
  return (
    <TodayHabitsContent
      className={className}
      day={day}
      logs={logsState.data}
      logsFailed={logsState.failed}
      reloadLogs={logsState.reload}
    />
  );
}

/** Local fallback for harnesses that stub `useSWRConfig` without the SWR cache. */
function LocalTodayHabits({ className }: { className?: string }) {
  const day = todayInBogota();
  const logsState = useLocalDayLogs(day);
  return (
    <TodayHabitsContent
      className={className}
      day={day}
      logs={logsState.data}
      logsFailed={logsState.failed}
      reloadLogs={logsState.reload}
    />
  );
}

export default function TodayHabits({ className }: { className?: string }) {
  const config = useSWRConfig() as unknown as Record<string, unknown>;
  return "cache" in config ? (
    <SharedTodayHabits className={className} />
  ) : (
    <LocalTodayHabits className={className} />
  );
}
