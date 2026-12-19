"use client";

import Link from "next/link";
import { deck } from "@/components/ui/deckStyles";
import type {
  ExerciseAdherenceWire,
  ExerciseProfileWire,
} from "@/lib/api/exercise";
import {
  formatShortDate,
  toFiniteNumber,
  toStringList,
  weekRangeOf,
} from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";
import { BookIcon, BulbIcon, CheckIcon, ClockIcon } from "./ExerciseIcons";

const SIDE_CARD = "rounded-xl border border-hair bg-card p-5 shadow-sm";
const SIDE_TITLE = "font-display text-base font-semibold leading-[22px] text-instrument";
const SIDE_SUB = "mt-0.5 text-xs leading-4 text-muted";

export function AdherenceCard({
  adherence,
  hints,
  today,
}: {
  adherence: ExerciseAdherenceWire | null | undefined;
  hints?: string[] | null;
  today: string;
}) {
  const planned = Math.max(0, Math.round(toFiniteNumber(adherence?.week_planned) ?? 0));
  const completed = Math.max(0, Math.round(toFiniteNumber(adherence?.week_completed) ?? 0));
  const rawPct = toFiniteNumber(adherence?.week_percent);
  const pct =
    rawPct !== null
      ? Math.min(100, Math.max(0, Math.round(rawPct)))
      : planned > 0
        ? Math.min(100, Math.max(0, Math.round((completed / planned) * 100)))
        : null;
  const currentStreak = toFiniteNumber(adherence?.current_streak_days);
  const bestStreak = toFiniteNumber(adherence?.best_streak_days);
  const minutes = toFiniteNumber(adherence?.minutes_this_week);
  const fallbackWeek = weekRangeOf(today);
  const weekStart = adherence?.week_start?.trim() || fallbackWeek.start;
  const weekEnd = adherence?.week_end?.trim() || fallbackWeek.end;
  const hint =
    adherence?.hint?.trim() ||
    (hints ?? []).map((entry) => entry.trim()).find(Boolean) ||
    "";
  const hasCaption = planned > 0 || completed > 0;
  const none = t("exercise.adherenceNone");
  const pctNumber = pct ?? 0;

  return (
    <section aria-labelledby="exercise-adherence-title" className={SIDE_CARD}>
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <h2 id="exercise-adherence-title" className={SIDE_TITLE}>
            {t("exercise.adherenceTitle")}
          </h2>
          <p className={SIDE_SUB}>
            {t("exercise.adherenceWeekRange", {
              start: formatShortDate(weekStart),
              end: formatShortDate(weekEnd),
            })}
          </p>
        </div>
        <span className={`${deck.countPill} shrink-0`}>
          {t("exercise.adherenceSevenDays")}
        </span>
      </div>

      <div className="mt-3 flex items-baseline justify-between gap-3">
        <p className="tnum font-mono text-3xl font-bold leading-8 tracking-[-0.02em] text-instrument">
          {pct !== null ? t("exercise.adherencePercent", { pct }) : none}
        </p>
        <p className="max-w-[55%] text-right text-xs leading-4 text-muted">
          {hasCaption
            ? t("exercise.adherenceCaption", { completed, planned })
            : t("exercise.adherenceEmpty")}
        </p>
      </div>

      <div
        role="img"
        aria-label={t("exercise.adherenceProgressAria", {
          completed,
          planned,
          pct: pctNumber,
        })}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-deck"
      >
        <div
          className="h-full rounded-full bg-gradient-to-r from-signal-deep to-signal shadow-[0_0_8px_rgba(56,189,248,0.5)] motion-reduce:transition-none"
          style={{ width: `${pctNumber}%` }}
        />
      </div>

      <dl className="mt-3 flex flex-col gap-2">
        <div className="flex justify-between gap-3 text-xs leading-4">
          <dt className="text-muted">{t("exercise.adherenceCurrentStreak")}</dt>
          <dd className="tnum font-mono font-semibold text-flow-soft">
            {currentStreak !== null
              ? t("exercise.adherenceDays", { n: Math.round(currentStreak) })
              : none}
          </dd>
        </div>
        <div className="flex justify-between gap-3 text-xs leading-4">
          <dt className="text-muted">{t("exercise.adherenceBestStreak")}</dt>
          <dd className="tnum font-mono font-semibold text-instrument">
            {bestStreak !== null
              ? t("exercise.adherenceDays", { n: Math.round(bestStreak) })
              : none}
          </dd>
        </div>
        <div className="flex justify-between gap-3 text-xs leading-4">
          <dt className="text-muted">{t("exercise.adherenceMinutesWeek")}</dt>
          <dd className="tnum font-mono font-semibold text-instrument">
            {minutes !== null
              ? t("exercise.minutesShort", { n: Math.round(minutes) })
              : none}
          </dd>
        </div>
      </dl>

      {hint ? (
        <div className="mt-3 flex gap-2.5 rounded-lg border border-signal/25 bg-signal/[0.07] px-3 py-2.5">
          <BulbIcon className="mt-px h-4 w-4 shrink-0 text-signal" />
          <p className="text-xs leading-4 text-instrument-dim">{hint}</p>
        </div>
      ) : null}

      <Link href="/dashboard/ejercicio/progreso/" className={deck.cardFooterLink}>
        {t("exercise.viewProgress")}
        <span aria-hidden="true">→</span>
      </Link>
    </section>
  );
}

export function ProfileCard({
  profile,
  profileComplete,
}: {
  profile: ExerciseProfileWire | null | undefined;
  profileComplete: boolean;
}) {
  const equipment = toStringList(profile?.equipment);
  const goal = toStringList(profile?.goals).join(", ");
  const rows = [
    profile?.level?.trim()
      ? { label: t("exercise.profileLevel"), value: profile.level.trim() }
      : null,
    goal ? { label: t("exercise.profileGoal"), value: goal } : null,
    profile?.limitations?.trim()
      ? { label: t("exercise.profileLimitation"), value: profile.limitations.trim() }
      : null,
  ].filter((row): row is { label: string; value: string } => row !== null);

  return (
    <section aria-labelledby="exercise-profile-title" className={SIDE_CARD}>
      <h2 id="exercise-profile-title" className={SIDE_TITLE}>
        {t("exercise.profileTitle")}
      </h2>
      <p className={SIDE_SUB}>{t("exercise.profileSubtitle")}</p>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {equipment.length > 0 ? (
          equipment.map((item) => (
            <span
              key={item}
              className="inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim"
            >
              {item}
            </span>
          ))
        ) : (
          <span className="inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-muted">
            {t("exercise.noEquipment")}
          </span>
        )}
      </div>

      {rows.length > 0 ? (
        <dl className="mt-3 flex flex-col gap-2">
          {rows.map((row) => (
            <div key={row.label} className="flex justify-between gap-3 text-xs leading-4">
              <dt className="shrink-0 text-muted">{row.label}</dt>
              <dd className="break-words text-right text-instrument-dim">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {!profileComplete ? (
        <p className="mt-3 text-xs leading-4 text-warn-soft">
          {t("exercise.profileEmptyHint")}
        </p>
      ) : null}

      <Link href="/dashboard/ejercicio/perfil/" className={deck.cardFooterLink}>
        {t("exercise.profileEdit")}
        <span aria-hidden="true">→</span>
      </Link>
    </section>
  );
}

export function SessionRulesCard() {
  return (
    <section aria-labelledby="exercise-rules-title" className={SIDE_CARD}>
      <h2 id="exercise-rules-title" className={SIDE_TITLE}>
        {t("exercise.rulesTitle")}
      </h2>
      <p className={SIDE_SUB}>{t("exercise.rulesSubtitle")}</p>
      <ul className="mt-3 flex flex-col gap-2">
        <li className="flex items-start gap-2 text-xs leading-4 text-muted">
          <CheckIcon className="mt-px h-3.5 w-3.5 shrink-0 text-signal" />
          <span>
            <strong className="font-semibold text-instrument-dim">
              {t("exercise.rule1Strong")}
            </strong>
            {t("exercise.rule1Rest")}
          </span>
        </li>
        <li className="flex items-start gap-2 text-xs leading-4 text-muted">
          <ClockIcon className="mt-px h-3.5 w-3.5 shrink-0 text-signal" />
          <span>
            {t("exercise.rule2Before")}
            <strong className="font-semibold text-instrument-dim">
              {t("exercise.rule2Strong")}
            </strong>
            {t("exercise.rule2After")}
          </span>
        </li>
        <li className="flex items-start gap-2 text-xs leading-4 text-muted">
          <BookIcon className="mt-px h-3.5 w-3.5 shrink-0 text-signal" />
          <span>
            {t("exercise.rule3Before")}
            <strong className="font-semibold text-instrument-dim">
              {t("exercise.rule3Strong")}
            </strong>
            {t("exercise.rule3After")}
          </span>
        </li>
      </ul>
    </section>
  );
}
