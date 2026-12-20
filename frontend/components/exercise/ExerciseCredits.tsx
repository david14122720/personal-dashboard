"use client";

import { deck } from "@/components/ui/deckStyles";
import { t } from "@/lib/i18n";

const SOURCE_LINK =
  "inline-flex min-h-11 items-center gap-1.5 text-xs font-semibold text-signal transition-colors hover:text-signal-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal";

const SOURCE_TITLE = "font-display text-base font-semibold text-instrument";
const SOURCE_BODY = "mt-1 text-xs leading-5 text-muted";

/**
 * Full "Créditos" section for the exercise module: every third-party source,
 * its license/attribution requirements and links (noreferrer/noopener).
 * Per-media attribution is also rendered next to each displayed medium.
 */
export default function ExerciseCredits({
  attributions = [],
}: {
  attributions?: string[];
}) {
  const uniqueAttributions = Array.from(
    new Set(attributions.map((entry) => entry.trim()).filter(Boolean)),
  );

  return (
    <section
      aria-labelledby="exercise-credits-title"
      className={deck.panel}
    >
      <div className="flex flex-col gap-1">
        <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
          {t("exercise.credits.eyebrow")}
        </p>
        <h2
          id="exercise-credits-title"
          className="font-display text-xl font-semibold tracking-[-0.01em] text-instrument"
        >
          {t("exercise.credits.title")}
        </h2>
        <p className="text-xs leading-4 text-muted">
          {t("exercise.credits.subtitle")}
        </p>
      </div>

      <div
        role="group"
        aria-label={t("exercise.credits.sourcesLabel")}
        className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2"
      >
        <article className="rounded-lg border border-hair bg-panel/60 p-3.5">
          <h3 className={SOURCE_TITLE}>{t("exercise.credits.freeExerciseDbTitle")}</h3>
          <p className={SOURCE_BODY}>{t("exercise.credits.freeExerciseDbBody")}</p>
          <a
            href="https://github.com/yuhonas/free-exercise-db"
            target="_blank"
            rel="noreferrer noopener"
            className={`${SOURCE_LINK} mt-2`}
          >
            {t("exercise.credits.freeExerciseDbLink")}
            <span aria-hidden="true">↗</span>
          </a>
        </article>

        <article className="rounded-lg border border-hair bg-panel/60 p-3.5">
          <h3 className={SOURCE_TITLE}>{t("exercise.credits.repdbTitle")}</h3>
          <p className={SOURCE_BODY}>{t("exercise.credits.repdbBody")}</p>
          <ul className="mt-2 flex flex-col gap-1.5 text-xs leading-4 text-instrument-dim">
            <li className="rounded-md border border-hair bg-card px-2.5 py-2">
              {t("exercise.credits.repdbAttribution")}
            </li>
          </ul>
          <div className="mt-2 flex flex-wrap gap-x-4">
            <a
              href="https://repdb.co"
              target="_blank"
              rel="noreferrer noopener"
              className={SOURCE_LINK}
            >
              {t("exercise.credits.repdbLink")}
              <span aria-hidden="true">↗</span>
            </a>
            <a
              href="https://github.com/sergei-argutin/exercise-dataset"
              target="_blank"
              rel="noreferrer noopener"
              className={SOURCE_LINK}
            >
              {t("exercise.credits.repdbRepoLink")}
              <span aria-hidden="true">↗</span>
            </a>
          </div>
        </article>

        <article className="rounded-lg border border-hair bg-panel/60 p-3.5">
          <h3 className={SOURCE_TITLE}>{t("exercise.credits.exercemusTitle")}</h3>
          <p className={SOURCE_BODY}>{t("exercise.credits.exercemusBody")}</p>
          <ul className="mt-2 flex flex-col gap-1.5 text-xs leading-4 text-instrument-dim">
            <li className="rounded-md border border-hair bg-card px-2.5 py-2">
              {t("exercise.credits.exercemusAttribution")}
            </li>
          </ul>
          <a
            href="https://github.com/exercemus/exercises"
            target="_blank"
            rel="noreferrer noopener"
            className={`${SOURCE_LINK} mt-2`}
          >
            {t("exercise.credits.exercemusLink")}
            <span aria-hidden="true">↗</span>
          </a>
        </article>

        <article className="rounded-lg border border-hair bg-panel/60 p-3.5">
          <h3 className={SOURCE_TITLE}>{t("exercise.credits.manualTitle")}</h3>
          <p className={SOURCE_BODY}>{t("exercise.credits.manualBody")}</p>
          <ul className="mt-2 flex flex-col gap-1.5 text-xs leading-4 text-instrument-dim">
            <li className="rounded-md border border-hair bg-card px-2.5 py-2">
              {t("exercise.credits.manualAttribution")}
            </li>
          </ul>
        </article>
      </div>

      <div className="mt-4 rounded-lg border border-hair bg-card p-3.5">
        <h3 className="font-mono text-[11px] font-bold uppercase leading-4 tracking-[0.08em] text-signal-soft">
          {t("exercise.credits.attributionsTitle")}
        </h3>
        <p className="mt-1 text-xs leading-4 text-muted">
          {t("exercise.credits.attributionHint")}
        </p>
        <ul className="mt-2 flex list-disc flex-col gap-1 pl-5 text-xs leading-5 text-instrument-dim">
          {uniqueAttributions.length > 0 ? (
            uniqueAttributions.map((entry) => (
              <li key={entry} className="break-words">
                {entry}
              </li>
            ))
          ) : (
            <>
              <li>{t("exercise.credits.repdbAttribution")}</li>
              <li>{t("exercise.credits.exercemusAttribution")}</li>
              <li>{t("exercise.credits.manualAttribution")}</li>
            </>
          )}
        </ul>
      </div>
    </section>
  );
}
