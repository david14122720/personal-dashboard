"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  createExerciseCatalog,
  patchExerciseCatalog,
  type CreateExerciseCatalogBody,
  type ExerciseCatalogWire,
  type PatchExerciseCatalogBody,
} from "@/lib/api/exercise";
import {
  CATEGORY_TOKENS,
  EQUIPMENT_TOKENS,
  FORCE_TOKENS,
  LEVEL_TOKENS,
  MECHANIC_TOKENS,
  MUSCLE_TOKENS,
  categoryLabel,
  equipmentLabel,
  forceLabel,
  levelLabel,
  mechanicLabel,
  muscleLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

function splitLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeTokenList(values: string[], allowed: readonly string[]): string[] {
  const allowedSet = new Set(allowed);
  return values.map((token) => token.trim().toLowerCase()).filter((token) => allowedSet.has(token));
}

interface FormState {
  name: string;
  nameEs: string;
  force: string;
  level: string;
  mechanic: string;
  equipment: string[];
  primaryMuscles: string[];
  secondaryMuscles: string[];
  instructions: string;
  instructionsEs: string;
  category: string;
  images: string;
  active: boolean;
}

function initialState(exercise: ExerciseCatalogWire | null): FormState {
  return {
    name: exercise?.name ?? "",
    nameEs: exercise?.name_es ?? "",
    force: (exercise?.force ?? "").trim().toLowerCase(),
    level: (exercise?.level ?? "").trim().toLowerCase(),
    mechanic: (exercise?.mechanic ?? "").trim().toLowerCase(),
    equipment: normalizeTokenList(exercise?.equipment ?? [], EQUIPMENT_TOKENS),
    primaryMuscles: normalizeTokenList(exercise?.primary_muscles ?? [], MUSCLE_TOKENS),
    secondaryMuscles: normalizeTokenList(exercise?.secondary_muscles ?? [], MUSCLE_TOKENS),
    instructions: (exercise?.instructions ?? []).join("\n"),
    instructionsEs: (exercise?.instructions_es ?? []).join("\n"),
    category: (exercise?.category ?? "").trim().toLowerCase(),
    images: (exercise?.images ?? []).join("\n"),
    active: exercise?.active ?? true,
  };
}

function validateImages(raw: string): { valid: boolean; urls: string[] } {
  const lines = splitLines(raw);
  for (const line of lines) {
    if (
      line.length > 500 ||
      /\s/.test(line) ||
      !/^https?:\/\//i.test(line)
    ) {
      return { valid: false, urls: [] };
    }
  }
  return { valid: true, urls: lines };
}

function validateForm(state: FormState, datasetMode: boolean): string | null {
  if (!datasetMode) {
    const name = state.name.trim();
    if (!name) return t("exercise.catalogForm.errors.nameRequired");
    if (name.length > 200) return t("exercise.catalogForm.errors.nameTooLong");
  }
  if (state.nameEs.trim().length > 200) {
    return t("exercise.catalogForm.errors.nameTooLong");
  }
  for (const line of [...splitLines(state.instructions), ...splitLines(state.instructionsEs)]) {
    if (line.length > 2000) {
      return t("exercise.catalogForm.errors.instructionsTooLong");
    }
  }
  if (!datasetMode) {
    const images = validateImages(state.images);
    if (!images.valid) return t("exercise.catalogForm.errors.imagesInvalid");
  }
  return null;
}

export default function ExerciseCatalogFormModal({
  mode,
  exercise,
  onClose,
  onSaved,
}: {
  mode: "create" | "edit";
  exercise: ExerciseCatalogWire | null;
  onClose: () => void;
  onSaved: (exercise: ExerciseCatalogWire) => void | Promise<void>;
}) {
  const uid = useId().replace(/:/g, "");
  const datasetMode =
    mode === "edit" && (exercise?.source ?? "free-exercise-db") !== "custom";
  const [state, setState] = useState<FormState>(() => initialState(exercise));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const title = datasetMode
    ? t("exercise.catalogForm.editTitleDataset")
    : mode === "create"
      ? t("exercise.catalogForm.createTitle")
      : t("exercise.catalogForm.editTitleCustom");
  const subtitle = datasetMode
    ? t("exercise.catalogForm.editSubtitleDataset")
    : mode === "create"
      ? t("exercise.catalogForm.createSubtitle")
      : t("exercise.catalogForm.editSubtitleCustom");

  function patch(patchState: Partial<FormState>): void {
    setState((current) => ({ ...current, ...patchState }));
  }

  function toggleList(
    key: "equipment" | "primaryMuscles" | "secondaryMuscles",
    token: string,
  ): void {
    setState((current) => {
      const values = current[key];
      return {
        ...current,
        [key]: values.includes(token)
          ? values.filter((entry) => entry !== token)
          : [...values, token],
      };
    });
  }

  function buildCustomFields(): CreateExerciseCatalogBody {
    const instructionsEs = splitLines(state.instructionsEs);
    return {
      name: state.name.trim(),
      force: state.force || null,
      level: state.level || null,
      mechanic: state.mechanic || null,
      equipment: state.equipment,
      primary_muscles: state.primaryMuscles,
      secondary_muscles: state.secondaryMuscles,
      instructions: splitLines(state.instructions),
      category: state.category || null,
      images: validateImages(state.images).urls,
      name_es: state.nameEs.trim() ? state.nameEs.trim() : null,
      instructions_es: instructionsEs.length > 0 ? instructionsEs : null,
      active: state.active,
    };
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setError(null);
    const failure = validateForm(state, datasetMode);
    if (failure) {
      setError(failure);
      return;
    }
    setPending(true);
    try {
      let saved: ExerciseCatalogWire;
      if (mode === "create") {
        saved = await createExerciseCatalog(buildCustomFields());
      } else if (!exercise) {
        throw new Error("missing exercise");
      } else if (datasetMode) {
        const instructionsEs = splitLines(state.instructionsEs);
        const body: PatchExerciseCatalogBody = {
          name_es: state.nameEs.trim() ? state.nameEs.trim() : null,
          instructions_es: instructionsEs.length > 0 ? instructionsEs : null,
          active: state.active,
        };
        saved = await patchExerciseCatalog(exercise.id, body);
      } else {
        const body: PatchExerciseCatalogBody = buildCustomFields();
        saved = await patchExerciseCatalog(exercise.id, body);
      }
      await onSaved(saved);
    } catch (err) {
      setError(serverMessage(err, t("exercise.catalogForm.saveFailed")));
    } finally {
      setPending(false);
    }
  }

  const formId = `catalog-form-${uid}`;

  return (
    <ExerciseModal
      title={title}
      subtitle={subtitle}
      onClose={onClose}
      panelClassName="max-w-3xl"
    >
      <form noValidate className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}

        {datasetMode && exercise ? (
          <div className="rounded-lg border border-hair bg-panel/60 p-3 text-xs leading-5 text-instrument-dim">
            <p className="font-semibold text-instrument">{exercise.name}</p>
            <p className="mt-0.5 text-muted">{t("exercise.library.detailDatasetHint")}</p>
          </div>
        ) : null}

        {!datasetMode ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <label htmlFor={`${formId}-name`} className={LABEL_CLASS}>
                {t("exercise.catalogForm.nameLabel")}
              </label>
              <input
                id={`${formId}-name`}
                type="text"
                value={state.name}
                onChange={(event) => patch({ name: event.target.value })}
                placeholder={t("exercise.catalogForm.namePlaceholder")}
                className={FIELD_CLASS}
              />
            </div>
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${formId}-name-es`} className={LABEL_CLASS}>
            {t("exercise.catalogForm.nameEsLabel")}
          </label>
          <input
            id={`${formId}-name-es`}
            type="text"
            value={state.nameEs}
            onChange={(event) => patch({ nameEs: event.target.value })}
            placeholder={t("exercise.catalogForm.nameEsPlaceholder")}
            className={FIELD_CLASS}
          />
        </div>

        {!datasetMode ? (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${formId}-force`} className={LABEL_CLASS}>
                  {t("exercise.catalogForm.forceLabel")}
                </label>
                <select
                  id={`${formId}-force`}
                  value={state.force}
                  onChange={(event) => patch({ force: event.target.value })}
                  className={FIELD_CLASS}
                >
                  <option value="">{t("exercise.catalogForm.forceNone")}</option>
                  {FORCE_TOKENS.map((token) => (
                    <option key={token} value={token}>
                      {forceLabel(token)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${formId}-level`} className={LABEL_CLASS}>
                  {t("exercise.catalogForm.levelLabel")}
                </label>
                <select
                  id={`${formId}-level`}
                  value={state.level}
                  onChange={(event) => patch({ level: event.target.value })}
                  className={FIELD_CLASS}
                >
                  <option value="">{t("exercise.catalogForm.levelNone")}</option>
                  {LEVEL_TOKENS.map((token) => (
                    <option key={token} value={token}>
                      {levelLabel(token)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${formId}-mechanic`} className={LABEL_CLASS}>
                  {t("exercise.catalogForm.mechanicLabel")}
                </label>
                <select
                  id={`${formId}-mechanic`}
                  value={state.mechanic}
                  onChange={(event) => patch({ mechanic: event.target.value })}
                  className={FIELD_CLASS}
                >
                  <option value="">{t("exercise.catalogForm.mechanicNone")}</option>
                  {MECHANIC_TOKENS.map((token) => (
                    <option key={token} value={token}>
                      {mechanicLabel(token)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <fieldset className="min-w-0 border-0 p-0">
              <legend className={LABEL_CLASS}>
                {t("exercise.catalogForm.equipmentLabel")}
              </legend>
              <p className="mt-1 text-xs text-muted">
                {t("exercise.catalogForm.equipmentHint")}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {EQUIPMENT_TOKENS.map((token) => {
                  const selected = state.equipment.includes(token);
                  return (
                    <button
                      key={token}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleList("equipment", token)}
                      className={`inline-flex min-h-11 items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                        selected
                          ? "border-signal/50 bg-signal/15 text-signal-soft"
                          : "border-hair bg-card text-instrument-dim hover:border-hair-strong hover:text-instrument"
                      }`}
                    >
                      {equipmentLabel(token)}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <fieldset className="min-w-0 border-0 p-0">
              <legend className={LABEL_CLASS}>
                {t("exercise.catalogForm.primaryLabel")}
              </legend>
              <p className="mt-1 text-xs text-muted">
                {t("exercise.catalogForm.musclesHint")}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {MUSCLE_TOKENS.map((token) => {
                  const selected = state.primaryMuscles.includes(token);
                  return (
                    <button
                      key={token}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleList("primaryMuscles", token)}
                      className={`inline-flex min-h-11 items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                        selected
                          ? "border-signal/50 bg-signal/15 text-signal-soft"
                          : "border-hair bg-card text-instrument-dim hover:border-hair-strong hover:text-instrument"
                      }`}
                    >
                      {muscleLabel(token)}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <fieldset className="min-w-0 border-0 p-0">
              <legend className={LABEL_CLASS}>
                {t("exercise.catalogForm.secondaryLabel")}
              </legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {MUSCLE_TOKENS.map((token) => {
                  const selected = state.secondaryMuscles.includes(token);
                  return (
                    <button
                      key={token}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleList("secondaryMuscles", token)}
                      className={`inline-flex min-h-11 items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                        selected
                          ? "border-signal/50 bg-signal/15 text-signal-soft"
                          : "border-hair bg-card text-instrument-dim hover:border-hair-strong hover:text-instrument"
                      }`}
                    >
                      {muscleLabel(token)}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </>
        ) : null}

        <div className="flex flex-col gap-1.5">
          {datasetMode ? (
            <p className={LABEL_CLASS}>{t("exercise.catalogForm.instructionsLabel")}</p>
          ) : (
            <label htmlFor={`${formId}-instructions`} className={LABEL_CLASS}>
              {t("exercise.catalogForm.instructionsLabel")}
            </label>
          )}
          {datasetMode && exercise ? (
            <p className="rounded-lg border border-hair bg-panel/50 p-2 text-xs leading-5 text-muted">
              {(exercise.instructions ?? []).join(" · ") || t("exercise.library.detailInstructionsEmpty")}
            </p>
          ) : (
            <textarea
              id={`${formId}-instructions`}
              rows={3}
              value={state.instructions}
              onChange={(event) => patch({ instructions: event.target.value })}
              placeholder={t("exercise.catalogForm.instructionsPlaceholder")}
              className={`${FIELD_CLASS} py-2`}
            />
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${formId}-instructions-es`} className={LABEL_CLASS}>
            {t("exercise.catalogForm.instructionsEsLabel")}
          </label>
          <textarea
            id={`${formId}-instructions-es`}
            rows={3}
            value={state.instructionsEs}
            onChange={(event) => patch({ instructionsEs: event.target.value })}
            placeholder={t("exercise.catalogForm.instructionsEsPlaceholder")}
            className={`${FIELD_CLASS} py-2`}
          />
        </div>

        {!datasetMode ? (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${formId}-category`} className={LABEL_CLASS}>
                {t("exercise.catalogForm.categoryLabel")}
              </label>
              <select
                id={`${formId}-category`}
                value={state.category}
                onChange={(event) => patch({ category: event.target.value })}
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.catalogForm.categoryNone")}</option>
                {CATEGORY_TOKENS.map((token) => (
                  <option key={token} value={token}>
                    {categoryLabel(token)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${formId}-images`} className={LABEL_CLASS}>
                {t("exercise.catalogForm.imagesLabel")}
              </label>
              <textarea
                id={`${formId}-images`}
                rows={2}
                value={state.images}
                onChange={(event) => patch({ images: event.target.value })}
                placeholder={t("exercise.catalogForm.imagesPlaceholder")}
                className={`${FIELD_CLASS} py-2`}
              />
            </div>
          </>
        ) : null}

        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-hair bg-card p-3">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-instrument">
              {t("exercise.catalogForm.activeLabel")}
            </p>
            <p className="mt-0.5 text-[11px] leading-4 text-muted">
              {t("exercise.catalogForm.activeHint")}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={state.active}
            aria-label={t("exercise.catalogForm.activeLabel")}
            onClick={() => patch({ active: !state.active })}
            className="inline-flex h-11 w-12 shrink-0 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
          >
            <span
              aria-hidden="true"
              className={`flex h-6 w-11 items-center rounded-full border px-0.5 transition-colors ${
                state.active
                  ? "justify-end border-signal/60 bg-signal/25"
                  : "justify-start border-hair bg-deck"
              }`}
            >
              <span
                className={`h-4 w-4 rounded-full transition-colors ${
                  state.active ? "bg-signal" : "bg-muted"
                }`}
              />
            </span>
          </button>
        </div>

        <div className="flex flex-col gap-2 border-t border-hair pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.catalogForm.cancel")}
          </button>
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {pending ? t("exercise.catalogForm.saving") : t("exercise.catalogForm.save")}
          </button>
        </div>
      </form>
    </ExerciseModal>
  );
}
