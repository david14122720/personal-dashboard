"use client";

import { useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  deleteExerciseCatalog,
  patchExerciseCatalog,
  useExerciseMediaActions,
  type ExerciseCatalogWire,
  type ExerciseMediaInput,
  type ExerciseMediaType,
  type ExerciseMediaWire,
} from "@/lib/api/exercise";
import {
  isCallerManualMedia,
  toExerciseMediaInput,
  validateExerciseMediaUrl,
  type ExerciseMediaUrlError,
} from "@/lib/exercise/media";
import {
  catalogDisplayName,
  categoryLabel,
  equipmentLabel,
  forceLabel,
  levelLabel,
  mechanicLabel,
  muscleLabel,
} from "@/lib/exercise/options";
import { t, type EsKey } from "@/lib/i18n";
import ExerciseMedia from "./ExerciseMedia";
import ExerciseModal from "./ExerciseModal";
import ExerciseThumbnail from "./ExerciseThumbnail";

const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const SECTION_LABEL =
  "font-mono text-[11px] font-bold uppercase leading-4 tracking-[0.08em] text-signal-soft";

function nonEmptyLines(lines: string[] | null | undefined): string[] {
  return (lines ?? []).map((line) => String(line ?? "").trim()).filter(Boolean);
}

const MEDIA_URL_ERROR_KEYS: Record<ExerciseMediaUrlError, EsKey> = {
  required: "exercise.media.errors.urlRequired",
  tooLong: "exercise.media.errors.urlTooLong",
  invalid: "exercise.media.errors.urlInvalid",
  https: "exercise.media.errors.urlHttps",
  host: "exercise.media.errors.hostNotAllowed",
};

const MEDIA_TYPE_KEYS: Record<string, EsKey> = {
  image: "exercise.media.typeImage",
  gif: "exercise.media.typeGif",
  video: "exercise.media.typeVideo",
  youtube: "exercise.media.typeYoutube",
};

function mediaTypeLabel(raw: string): string {
  const key = MEDIA_TYPE_KEYS[raw.trim().toLowerCase()];
  return key ? t(key) : t("exercise.media.typeUnknown");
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
  const { saveMedia, removeMedia } = useExerciseMediaActions();
  const [pending, setPending] = useState<"toggle" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [mediaOverride, setMediaOverride] = useState<{
    exerciseId: string;
    media: ExerciseMediaWire[];
  } | null>(null);
  const [mediaUrl, setMediaUrl] = useState("");
  const [mediaType, setMediaType] = useState<"" | ExerciseMediaType>("");
  const [mediaPending, setMediaPending] = useState<"add" | string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaSuccess, setMediaSuccess] = useState<string | null>(null);
  const isCustom = exercise.source === "custom";
  const isActive = exercise.active !== false;
  const { display, english } = catalogDisplayName(exercise);
  const image = (exercise.images?.[0] ?? "").trim();
  const effectiveMedia =
    mediaOverride?.exerciseId === exercise.id ? mediaOverride.media : exercise.media;
  const visibleMedia = Array.isArray(effectiveMedia) ? effectiveMedia : [];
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

  async function handleAddMedia(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (mediaPending) return;
    setMediaError(null);
    setMediaSuccess(null);
    const validation = validateExerciseMediaUrl(mediaUrl);
    if (validation) {
      setMediaError(t(MEDIA_URL_ERROR_KEYS[validation]));
      return;
    }
    setMediaPending("add");
    try {
      const existingManual = visibleMedia
        .filter(isCallerManualMedia)
        .map(toExerciseMediaInput);
      const newItem: ExerciseMediaInput = {
        url: mediaUrl.trim(),
        source: "manual",
        ...(mediaType ? { type: mediaType } : {}),
      };
      const updated = await saveMedia(exercise.id, [...existingManual, newItem]);
      setMediaOverride({ exerciseId: exercise.id, media: updated });
      setMediaUrl("");
      setMediaType("");
      setMediaSuccess(t("exercise.media.addSuccess"));
    } catch (err) {
      setMediaError(serverMessage(err, t("exercise.media.errors.addFailed")));
    } finally {
      setMediaPending(null);
    }
  }

  async function handleRemoveMedia(item: ExerciseMediaWire): Promise<void> {
    if (mediaPending) return;
    setMediaError(null);
    setMediaSuccess(null);
    setMediaPending(item.id);
    try {
      await removeMedia(exercise.id, item.id);
      setMediaOverride({
        exerciseId: exercise.id,
        media: visibleMedia.filter((entry) => entry.id !== item.id),
      });
      setMediaSuccess(t("exercise.media.removeSuccess"));
    } catch (err) {
      setMediaError(serverMessage(err, t("exercise.media.errors.removeFailed")));
    } finally {
      setMediaPending(null);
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
        {effectiveMedia !== undefined ? (
          <ExerciseMedia media={visibleMedia} name={display} size="md" />
        ) : image ? (
          <ExerciseThumbnail
            src={image}
            alt={t("exercise.library.imageAlt", { name: display })}
            className="flex h-44 w-full items-center justify-center overflow-hidden rounded-xl border border-hair bg-card"
          />
        ) : null}

        <section
          aria-labelledby="exercise-detail-media-title"
          className="rounded-lg border border-hair bg-card p-3"
        >
          <h3 id="exercise-detail-media-title" className={SECTION_LABEL}>
            {t("exercise.media.manageTitle")}
          </h3>
          <p className="mt-1 text-[11px] leading-4 text-muted">
            {t("exercise.media.manageHint")}
          </p>

          {mediaError ? (
            <p role="alert" className={`${deck.alertBanner} mt-2`}>
              {mediaError}
            </p>
          ) : null}
          {mediaSuccess ? (
            <p role="status" className={`${deck.successBanner} mt-2`}>
              {mediaSuccess}
            </p>
          ) : null}

          {visibleMedia.length > 0 ? (
            <ul
              aria-label={t("exercise.media.listLabel")}
              className="mt-2.5 flex flex-col gap-1.5"
            >
              {visibleMedia.map((item) => {
                const removable = isCallerManualMedia(item);
                const typeLabel = mediaTypeLabel(item.type);
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-hair bg-panel/60 px-2.5 py-2 text-xs leading-4"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-instrument">{typeLabel}</p>
                      <p className="break-all text-[11px] leading-4 text-muted">
                        {item.url}
                      </p>
                      <p className="break-words text-muted">
                        {t("exercise.media.sourceValue", { source: item.source })}
                      </p>
                      {item.license?.trim() ? (
                        <p className="break-words text-muted">
                          {t("exercise.media.licenseValue", {
                            license: item.license.trim(),
                          })}
                        </p>
                      ) : null}
                      {item.attribution_text?.trim() ? (
                        <p className="break-words text-instrument-dim">
                          {item.attribution_text.trim()}
                        </p>
                      ) : null}
                    </div>
                    {removable ? (
                      <button
                        type="button"
                        onClick={() => void handleRemoveMedia(item)}
                        disabled={mediaPending !== null}
                        aria-busy={mediaPending === item.id}
                        aria-label={t("exercise.media.removeAria", {
                          type: typeLabel,
                          name: display,
                        })}
                        className={`${deck.ghostButton} min-h-11 justify-center`}
                      >
                        {mediaPending === item.id
                          ? t("exercise.media.removing")
                          : t("exercise.media.removeAction")}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-xs leading-4 text-muted">
              {t("exercise.media.emptyList")}
            </p>
          )}

          <form
            noValidate
            onSubmit={(event) => void handleAddMedia(event)}
            className="mt-3 flex flex-col gap-2.5"
          >
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_180px]">
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="exercise-media-url"
                  className="text-[11px] font-bold uppercase tracking-wider text-faint"
                >
                  {t("exercise.media.urlLabel")}
                </label>
                <input
                  id="exercise-media-url"
                  type="url"
                  value={mediaUrl}
                  onChange={(event) => setMediaUrl(event.target.value)}
                  placeholder={t("exercise.media.urlPlaceholder")}
                  className={`${deck.fieldInput} min-h-11 text-sm`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="exercise-media-type"
                  className="text-[11px] font-bold uppercase tracking-wider text-faint"
                >
                  {t("exercise.media.typeSelectLabel")}
                </label>
                <select
                  id="exercise-media-type"
                  value={mediaType}
                  onChange={(event) =>
                    setMediaType(event.target.value as "" | ExerciseMediaType)
                  }
                  className={`${deck.fieldInput} min-h-11 text-sm`}
                >
                  <option value="">{t("exercise.media.typeAuto")}</option>
                  <option value="image">{t("exercise.media.typeImage")}</option>
                  <option value="gif">{t("exercise.media.typeGif")}</option>
                  <option value="video">{t("exercise.media.typeVideo")}</option>
                  <option value="youtube">{t("exercise.media.typeYoutube")}</option>
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={mediaPending !== null}
                aria-busy={mediaPending === "add"}
                className={`${deck.signalAction} min-h-11 justify-center`}
              >
                {mediaPending === "add"
                  ? t("exercise.media.adding")
                  : t("exercise.media.addAction")}
              </button>
              <span className="text-[11px] leading-4 text-muted">
                {t("exercise.media.curatedNote")}
              </span>
            </div>
          </form>
        </section>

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
