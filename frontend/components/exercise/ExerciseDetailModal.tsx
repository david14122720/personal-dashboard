"use client";

import { useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  deleteExerciseCatalog,
  patchExerciseCatalog,
  type ExerciseCatalogWire,
} from "@/lib/api/exercise";
import {
  catalogDisplayName,
  categoryLabel,
  equipmentLabel,
  forceLabel,
  levelLabel,
  mechanicLabel,
  muscleLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";
import ExerciseThumbnail from "./ExerciseThumbnail";

const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const SECTION_LABEL =
  "font-mono text-[11px] font-bold uppercase leading-4 tracking-[0.08em] text-signal-soft";

function nonEmptyLines(lines: string[] | null | undefined): string[] {
  return (lines ?? []).map((line) => String(line ?? "").trim()).filter(Boolean);
}

export default function ExerciseDetailModal({
  exercise,
  onClose,
  onUseInRoutine,
  onCreateManual,
  onEdit,
  onUpdated,
  onDeleted,
}: {
  exercise: ExerciseCatalogWire;
  onClose: () => void;
  onUseInRoutine: (exercise: ExerciseCatalogWire) => void;
  onCreateManual: () => void;
  onEdit: (exercise: ExerciseCatalogWire) => void;
  onUpdated: (exercise: ExerciseCatalogWire, message: string) => void | Promise<void>;
  onDeleted: (exercise: ExerciseCatalogWire) => void | Promise<void>;
}) {
  const [pending, setPending] = useState<"toggle" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const isCustom = exercise.source === "custom";
  const isActive = exercise.active !== false;
  const { display, english } = catalogDisplayName(exercise);
  const image = (exercise.images?.[0] ?? "").trim();
  const esInstructions = nonEmptyLines(exercise.instructions_es);
  const instructions =
    esInstructions.length > 0 ? esInstructions : nonEmptyLines(exercise.instructions);
  const primaryMuscles = (exercise.primary_muscles ?? []).map(muscleLabel).filter(Boolean);
  const secondaryMuscles = (exercise.secondary_muscles ?? []).map(muscleLabel).filter(Boolean);
  const equipment = (exercise.equipment ?? []).map(equipmentLabel).filter(Boolean);
  const force = forceLabel(exercise.force) || t("exercise.common.emptyValue");
  const mechanic = mechanicLabel(exercise.mechanic) || t("exercise.common.emptyValue");
  const level = levelLabel(exercise.level) || t("exercise.common.emptyValue");
  const category = categoryLabel(exercise.category) || t("exercise.common.emptyValue");

  async function handleToggle(): Promise<void> {
    if (pending) return;
    setError(null);
    setPending("toggle");
    try {
      const updated = await patchExerciseCatalog(exercise.id, {
        active: exercise.active === false,
      });
      await onUpdated(updated, t("exercise.library.toggleSuccess"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.library.toggleFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleDelete(): Promise<void> {
    if (pending) return;
    setError(null);
    setPending("delete");
    try {
      await deleteExerciseCatalog(exercise.id);
      await onDeleted(exercise);
    } catch (err) {
      setError(serverMessage(err, t("exercise.library.deleteFailed")));
    } finally {
      setPending(null);
    }
  }

  return (
    <ExerciseModal
      title={display}
      subtitle={english}
      onClose={onClose}
      panelClassName="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        {image ? (
          <ExerciseThumbnail
            src={image}
            alt={t("exercise.library.imageAlt", { name: display })}
            className="flex h-44 w-full items-center justify-center overflow-hidden rounded-xl border border-hair bg-card"
          />
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          <span className={CHIP}>{t("exercise.library.detailLevel")}: {level}</span>
          <span className={CHIP}>
            {t("exercise.library.detailCategory")}: {category}
          </span>
          {isCustom ? (
            <span className="inline-flex items-center rounded-md border border-signal/30 bg-signal/10 px-2.5 py-1 text-xs leading-4 text-signal-soft">
              {t("exercise.library.customBadge")}
            </span>
          ) : null}
          {!isActive ? (
            <span className="inline-flex items-center rounded-md border border-warn/40 bg-warn/10 px-2.5 py-1 text-xs leading-4 text-warn-soft">
              {t("exercise.library.inactiveBadge")}
            </span>
          ) : null}
          {exercise.home_only ? (
            <span className="inline-flex items-center rounded-md border border-signal/30 bg-signal/10 px-2.5 py-1 text-xs leading-4 text-signal-soft">
              {t("exercise.library.homeEligible")}
            </span>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <section aria-labelledby="exercise-detail-primary-muscles">
            <h3 id="exercise-detail-primary-muscles" className={SECTION_LABEL}>
              {t("exercise.library.detailPrimaryMuscles")}
            </h3>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {primaryMuscles.length > 0 ? (
                primaryMuscles.map((muscle) => (
                  <span key={muscle} className={CHIP}>
                    {muscle}
                  </span>
                ))
              ) : (
                <p className="text-xs text-muted">{t("exercise.library.detailNoPrimary")}</p>
              )}
            </div>
          </section>
          <section aria-labelledby="exercise-detail-secondary-muscles">
            <h3 id="exercise-detail-secondary-muscles" className={SECTION_LABEL}>
              {t("exercise.library.detailSecondaryMuscles")}
            </h3>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {secondaryMuscles.length > 0 ? (
                secondaryMuscles.map((muscle) => (
                  <span key={muscle} className={CHIP}>
                    {muscle}
                  </span>
                ))
              ) : (
                <p className="text-xs text-muted">{t("exercise.library.detailNoSecondary")}</p>
              )}
            </div>
          </section>
        </div>

        <dl className="grid grid-cols-1 gap-2 rounded-lg border border-hair bg-card p-3 text-xs leading-4 sm:grid-cols-2">
          <div className="flex justify-between gap-3">
            <dt className="text-muted">{t("exercise.library.detailForce")}</dt>
            <dd className="font-mono font-semibold text-instrument">{force}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted">{t("exercise.library.detailMechanic")}</dt>
            <dd className="font-mono font-semibold text-instrument">{mechanic}</dd>
          </div>
          <div className="flex justify-between gap-3 sm:col-span-2">
            <dt className="shrink-0 text-muted">{t("exercise.library.detailEquipment")}</dt>
            <dd className="break-words text-right text-instrument-dim">
              {equipment.length > 0 ? equipment.join(", ") : t("exercise.noEquipment")}
            </dd>
          </div>
        </dl>

        <section aria-labelledby="exercise-detail-instructions">
          <h3 id="exercise-detail-instructions" className={SECTION_LABEL}>
            {t("exercise.library.detailInstructions")}
          </h3>
          {instructions.length > 0 ? (
            <ol className="mt-2 flex list-decimal flex-col gap-1.5 pl-5 text-sm leading-5 text-instrument-dim">
              {instructions.map((line, index) => (
                <li key={`${index}-${line.slice(0, 24)}`} className="break-words">
                  {line}
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-2 text-xs text-muted">
              {t("exercise.library.detailInstructionsEmpty")}
            </p>
          )}
        </section>

        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}

        {deleteConfirmOpen ? (
          <div
            role="group"
            aria-label={t("exercise.library.deleteConfirmTitle")}
            className="rounded-lg border border-alert/40 bg-alert/10 p-3.5"
          >
            <p className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-alert-soft">
              {t("exercise.library.deleteConfirmTitle")}
            </p>
            <p className="mt-1 text-sm leading-5 text-instrument-dim">
              {t("exercise.library.deleteConfirm")}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={pending !== null}
                aria-busy={pending === "delete"}
                onClick={() => void handleDelete()}
                className={deck.dangerAction}
              >
                {pending === "delete"
                  ? t("exercise.library.deleting")
                  : t("exercise.library.deleteConfirmAction")}
              </button>
              <button
                type="button"
                disabled={pending !== null}
                onClick={() => setDeleteConfirmOpen(false)}
                className={`${deck.ghostButton} min-h-11 justify-center`}
              >
                {t("exercise.library.deleteCancel")}
              </button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2 border-t border-hair pt-4">
          <button
            type="button"
            onClick={() => onEdit(exercise)}
            disabled={pending !== null}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.library.detailEdit")}
          </button>
          <button
            type="button"
            onClick={() => void handleToggle()}
            disabled={pending !== null}
            aria-busy={pending === "toggle"}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {pending === "toggle"
              ? t("exercise.library.toggling")
              : isActive
                ? t("exercise.library.detailDeactivate")
                : t("exercise.library.detailActivate")}
          </button>
          {isCustom ? (
            <button
              type="button"
              onClick={() => setDeleteConfirmOpen(true)}
              disabled={pending !== null}
              className={`${deck.dangerAction} min-h-11`}
            >
              {t("exercise.library.detailDelete")}
            </button>
          ) : null}
        </div>

        {isCustom ? (
          <p className="text-[11px] leading-4 text-muted">
            {t("exercise.library.detailDatasetHint")}
          </p>
        ) : null}

        <div className="flex flex-col gap-2 border-t border-hair pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCreateManual}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.library.detailCreateManual")}
          </button>
          <button
            type="button"
            onClick={() => onUseInRoutine(exercise)}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {t("exercise.library.detailUseInRoutine")}
          </button>
        </div>
      </div>
    </ExerciseModal>
  );
}
