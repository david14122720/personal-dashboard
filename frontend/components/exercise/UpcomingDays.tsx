"use client";

import Link from "next/link";
import { deck } from "@/components/ui/deckStyles";
import type { ExerciseWorkoutWire } from "@/lib/api/exercise";
import {
  addDaysYmd,
  capitalize,
  formatDayNumber,
  formatLongWeekday,
  formatMonthShort,
  toFiniteNumber,
  toStringList,
} from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";
import SourceBadge from "./ExerciseBadges";

function UpcomingCard({
  workout,
  day,
  relation,
}: {
  workout: ExerciseWorkoutWire;
  day: string;
  relation: "tomorrow" | "dayAfter";
}) {
  const minutes = toFiniteNumber(workout.estimated_minutes ?? workout.planned_minutes);
  const equipment = toStringList(workout.equipment);
  const meta = [
    workout.focus?.trim(),
    minutes !== null ? t("exercise.minutesShort", { n: minutes }) : null,
    equipment.length > 0 ? equipment.join(", ") : null,
  ].filter((part): part is string => Boolean(part));
  const headingId = `exercise-upcoming-${workout.id}`;
  const weekday = capitalize(formatLongWeekday(day));
  const relationLabel =
    relation === "tomorrow"
      ? t("exercise.upcomingTomorrow", { weekday })
      : t("exercise.upcomingDayAfter", { weekday });

  return (
    <article
      aria-labelledby={headingId}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hair bg-card p-4 shadow-sm"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span aria-hidden="true" className={deck.dateBlock}>
          <span className={deck.dateBlockMonth}>{formatMonthShort(day).toUpperCase()}</span>
          <span className={deck.dateBlockDay}>{formatDayNumber(day)}</span>
        </span>
        <div className="min-w-0">
          <p className="font-mono text-[10px] leading-3 text-muted">{relationLabel}</p>
          <h3
            id={headingId}
            className="mt-0.5 break-words font-display text-base font-semibold leading-[22px] text-instrument"
          >
            {workout.title}
          </h3>
          {meta.length > 0 ? (
            <p className="mt-0.5 break-words text-xs leading-4 text-muted">
              {meta.join(" · ")}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <SourceBadge source={workout.source} />
        <Link
          href="/dashboard/ejercicio/semana/"
          aria-label={t("exercise.upcomingViewRoutineLabel", { title: workout.title })}
          className={deck.cardFooterLink}
        >
          {t("exercise.upcomingViewRoutine")}
          <span aria-hidden="true">→</span>
        </Link>
      </div>
    </article>
  );
}

export default function UpcomingDays({
  plannedWorkouts,
  today,
}: {
  plannedWorkouts: ExerciseWorkoutWire[];
  today: string;
}) {
  const tomorrow = addDaysYmd(today, 1);
  const dayAfter = addDaysYmd(today, 2);
  const byDate = (day: string) =>
    plannedWorkouts.find((workout) => (workout.date ?? "").slice(0, 10) === day) ?? null;
  const tomorrowWorkout = byDate(tomorrow);
  const dayAfterWorkout = byDate(dayAfter);
  const hasAny = Boolean(tomorrowWorkout || dayAfterWorkout);

  return (
    <section aria-labelledby="exercise-upcoming-title" className="mt-6">
      <div className="mb-2.5 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2
            id="exercise-upcoming-title"
            className="font-display text-xl font-semibold tracking-[-0.01em] text-instrument"
          >
            {t("exercise.upcomingTitle")}
          </h2>
          <p className={deck.sectionSubtitle}>{t("exercise.upcomingSubtitle")}</p>
        </div>
        <Link href="/dashboard/ejercicio/semana/" className={deck.cardFooterLink}>
          {t("exercise.upcomingViewWeek")}
          <span aria-hidden="true">→</span>
        </Link>
      </div>

      {hasAny ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {tomorrowWorkout ? (
            <UpcomingCard workout={tomorrowWorkout} day={tomorrow} relation="tomorrow" />
          ) : null}
          {dayAfterWorkout ? (
            <UpcomingCard workout={dayAfterWorkout} day={dayAfter} relation="dayAfter" />
          ) : null}
        </div>
      ) : (
        <p className="rounded-xl border border-dashed border-hair bg-panel/40 p-5 text-xs text-muted">
          {t("exercise.upcomingEmpty")}
        </p>
      )}
    </section>
  );
}
