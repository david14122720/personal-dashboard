"use client";

import { t } from "@/lib/i18n";
import { CoachStarIcon } from "./ExerciseIcons";

export type ExerciseSourceKind = "coach" | "manual" | "template";

export function sourceKind(source: string | null | undefined): ExerciseSourceKind {
  const value = (source ?? "").trim().toLowerCase();
  if (value === "agent") return "coach";
  if (value === "template") return "template";
  return "manual";
}

export function sourceLabel(source: string | null | undefined): string {
  const kind = sourceKind(source);
  if (kind === "coach") return t("exercise.sourceCoach");
  if (kind === "template") return t("exercise.sourceTemplate");
  return t("exercise.sourceManual");
}

export default function SourceBadge({
  source,
  className,
}: {
  source: string | null | undefined;
  className?: string;
}) {
  const kind = sourceKind(source);
  const tone =
    kind === "coach"
      ? "border-signal/30 bg-signal/15 text-signal-soft"
      : "border-warn/35 bg-warn/10 text-warn-soft";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase leading-[14px] tracking-[0.08em] ${tone} ${className ?? ""}`}
    >
      {kind === "coach" ? <CoachStarIcon className="h-3 w-3" /> : null}
      {sourceLabel(source)}
    </span>
  );
}
