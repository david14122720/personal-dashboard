"use client";

import Link from "next/link";
import { useState } from "react";
import { useSWRConfig } from "swr";
import DeckCard, { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import { deck } from "@/components/ui/deckStyles";
import {
  EXERCISE_CATALOG_LIMIT,
  isExerciseKey,
  useExerciseCatalog,
  type ExerciseCatalogQuery,
  type ExerciseCatalogWire,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import { formatLongDate, todayInBogota } from "@/lib/exercise/exercise";
import {
  CATEGORY_TOKENS,
  EQUIPMENT_TOKENS,
  LEVEL_TOKENS,
  MUSCLE_TOKENS,
  categoryLabel,
  catalogDisplayName,
  equipmentLabel,
  levelLabel,
  muscleLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseCatalogFormModal from "./ExerciseCatalogFormModal";
import ExerciseDetailModal from "./ExerciseDetailModal";
import { DumbbellIcon } from "./ExerciseIcons";
import ExerciseMedia from "./ExerciseMedia";
import ExerciseSubNav from "./ExerciseSubNav";
import ExerciseThumbnail from "./ExerciseThumbnail";
import RoutineCreateModal from "./RoutineCreateModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;
const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";

interface ActiveFilter {
  key: string;
  label: string;
  remove: () => void;
}

function CloseSmallIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" className={className}>
      <path
        d="M5 5l10 10M15 5L5 15"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CatalogSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.library.loading")}
      aria-busy="true"
      className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
    >
      {[0, 1, 2, 3, 4, 5].map((key) => (
        <div
          key={key}
          className="h-44 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}

function CatalogCard({
  exercise,
  onOpen,
}: {
  exercise: ExerciseCatalogWire;
  onOpen: (exercise: ExerciseCatalogWire) => void;
}) {
  const { display, english } = catalogDisplayName(exercise);
  const image = (exercise.images?.[0] ?? "").trim();
  const media = exercise.media;
  const primaryMuscles = (exercise.primary_muscles ?? []).map(muscleLabel).filter(Boolean);
  const equipment = (exercise.equipment ?? []).map(equipmentLabel).filter(Boolean);
  const level = levelLabel(exercise.level);
  const category = categoryLabel(exercise.category);
  const headingId = `exercise-library-card-${exercise.id}-title`;

  return (
    <article
      aria-labelledby={headingId}
      className={`${deck.panel} flex h-full flex-col gap-3 p-4`}
    >
      <div className="flex min-w-0 items-start gap-3">
        {media !== undefined ? (
          <ExerciseMedia media={media} name={display} size="sm" />
        ) : (
          <ExerciseThumbnail
            src={image}
            alt={t("exercise.library.imageAlt", { name: display })}
          />
        )}
        <div className="min-w-0 flex-1">
          <h3
            id={headingId}
            className="break-words font-display text-base font-semibold leading-[22px] text-instrument"
          >
            {display}
          </h3>
          {english ? (
            <p className="mt-0.5 break-words font-mono text-[11px] leading-4 text-muted">
              {english}
            </p>
          ) : null}
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {level ? (
              <span className="inline-flex items-center rounded-full border border-signal/30 bg-signal/10 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
                {level}
              </span>
            ) : null}
            {category ? (
              <span className="inline-flex items-center rounded-full border border-hair bg-panel px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-instrument-dim">
                {category}
              </span>
            ) : null}
            {exercise.home_only ? (
              <span className="inline-flex items-center rounded-full border border-flow/40 bg-flow/10 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-flow-soft">
                {t("exercise.library.homeEligible")}
              </span>
            ) : null}
            {exercise.source === "custom" ? (
              <span className="inline-flex items-center rounded-full border border-signal/30 bg-signal/10 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
                {t("exercise.library.customBadge")}
              </span>
            ) : null}
            {exercise.active === false ? (
              <span className="inline-flex items-center rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-warn-soft">
                {t("exercise.library.inactiveBadge")}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {primaryMuscles.length > 0 ? (
          primaryMuscles.map((muscle) => (
            <span key={muscle} className={CHIP}>
              {muscle}
            </span>
          ))
        ) : (
          <span className={CHIP}>{t("exercise.library.detailNoPrimary")}</span>
        )}
        {equipment.length > 0 ? (
          equipment.map((token) => (
            <span key={token} className={CHIP}>
              {token}
            </span>
          ))
        ) : (
          <span className={CHIP}>{t("exercise.noEquipment")}</span>
        )}
      </div>

      <button
        type="button"
        onClick={() => onOpen(exercise)}
        aria-label={t("exercise.library.cardViewDetailLabel", { name: display })}
        className={`${deck.signalAction} mt-auto w-full`}
      >
        {t("exercise.library.cardViewDetail")}
      </button>
    </article>
  );
}

export default function LibraryScreen() {
  const { mutate: revalidate } = useSWRConfig();
  const [query, setQuery] = useState("");
  const [muscle, setMuscle] = useState("");
  const [equipment, setEquipment] = useState("");
  const [level, setLevel] = useState("");
  const [category, setCategory] = useState("");
  const [homeOnly, setHomeOnly] = useState(false);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [selectedExercise, setSelectedExercise] = useState<ExerciseCatalogWire | null>(null);
  const [catalogForm, setCatalogForm] = useState<
    { mode: "create"; exercise: null } | { mode: "edit"; exercise: ExerciseCatalogWire } | null
  >(null);
  const [catalogMessage, setCatalogMessage] = useState<string | null>(null);
  const [routineDraft, setRoutineDraft] = useState<{
    initialExercise: ExerciseCatalogWire | null;
    date: string;
  } | null>(null);
  const [createdRoutine, setCreatedRoutine] = useState<{ date: string } | null>(null);

  const filters: ExerciseCatalogQuery = {
    q: query,
    muscle,
    equipment,
    level,
    category,
    home_only: homeOnly,
    include_inactive: includeInactive,
    limit: EXERCISE_CATALOG_LIMIT,
  };
  const { data, error, isLoading, mutate: refetch } = useExerciseCatalog(filters);
  const exercises = Array.isArray(data) ? data : [];
  const hasActiveFilters = Boolean(
    query.trim() || muscle || equipment || level || category || homeOnly || includeInactive,
  );
  const showLoading = isLoading && data === undefined;
  const showError = Boolean(error) && data === undefined && !showLoading;
  const resultsCountLabel =
    exercises.length === 1
      ? t("exercise.library.resultsCountOne", { n: 1 })
      : t("exercise.library.resultsCount", { n: exercises.length });

  function clearFilters(): void {
    setQuery("");
    setMuscle("");
    setEquipment("");
    setLevel("");
    setCategory("");
    setHomeOnly(false);
    setIncludeInactive(false);
  }

  function openRoutine(initialExercise: ExerciseCatalogWire | null): void {
    setSelectedExercise(null);
    setRoutineDraft({ initialExercise, date: todayInBogota() });
  }

  function setFormStateForEdit(exercise: ExerciseCatalogWire): void {
    setCatalogMessage(null);
    setCatalogForm({ mode: "edit", exercise });
  }

  async function handleRoutineCreated(workout: ExerciseWorkoutWire): Promise<void> {
    const day = (workout.date ?? "").slice(0, 10);
    setCreatedRoutine({ date: day || todayInBogota() });
    await revalidate(isExerciseKey);
  }

  async function handleCatalogSaved(saved: ExerciseCatalogWire): Promise<void> {
    const created = catalogForm?.mode === "create";
    setCatalogForm(null);
    if (selectedExercise) setSelectedExercise(saved);
    setCatalogMessage(
      t(created ? "exercise.library.createdSuccess" : "exercise.library.updatedSuccess"),
    );
    await revalidate(isExerciseKey);
  }

  async function handleCatalogUpdated(
    updated: ExerciseCatalogWire,
    message: string,
  ): Promise<void> {
    setSelectedExercise(updated);
    setCatalogMessage(message);
    await revalidate(isExerciseKey);
  }

  async function handleCatalogDeleted(_exercise: ExerciseCatalogWire): Promise<void> {
    setSelectedExercise(null);
    setCatalogMessage(t("exercise.library.deletedSuccess"));
    await revalidate(isExerciseKey);
  }

  const activeFilters: ActiveFilter[] = [];
  if (query.trim()) {
    activeFilters.push({
      key: "q",
      label: t("exercise.library.activeFilterLabel", {
        label: t("exercise.library.searchLabel"),
        value: query.trim(),
      }),
      remove: () => setQuery(""),
    });
  }
  if (muscle) {
    activeFilters.push({
      key: "muscle",
      label: t("exercise.library.activeFilterLabel", {
        label: t("exercise.library.filterMuscle"),
        value: muscleLabel(muscle),
      }),
      remove: () => setMuscle(""),
    });
  }
  if (equipment) {
    activeFilters.push({
      key: "equipment",
      label: t("exercise.library.activeFilterLabel", {
        label: t("exercise.library.filterEquipment"),
        value: equipmentLabel(equipment),
      }),
      remove: () => setEquipment(""),
    });
  }
  if (level) {
    activeFilters.push({
      key: "level",
      label: t("exercise.library.activeFilterLabel", {
        label: t("exercise.library.filterLevel"),
        value: levelLabel(level),
      }),
      remove: () => setLevel(""),
    });
  }
  if (category) {
    activeFilters.push({
      key: "category",
      label: t("exercise.library.activeFilterLabel", {
        label: t("exercise.library.filterCategory"),
        value: categoryLabel(category),
      }),
      remove: () => setCategory(""),
    });
  }
  if (homeOnly) {
    activeFilters.push({
      key: "homeOnly",
      label: t("exercise.library.activeFilterHomeOnly"),
      remove: () => setHomeOnly(false),
    });
  }
  if (includeInactive) {
    activeFilters.push({
      key: "includeInactive",
      label: t("exercise.library.activeFilterIncludeInactive"),
      remove: () => setIncludeInactive(false),
    });
  }

  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.library.eyebrow")}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.library.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("exercise.library.subtitle")}
          </p>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
          <button
            type="button"
            onClick={() => {
              setCatalogMessage(null);
              setCatalogForm({ mode: "create", exercise: null });
            }}
            className={`${deck.headerActionSignal} w-full justify-center sm:w-auto`}
          >
            {t("exercise.library.newExercise")}
          </button>
          <button
            type="button"
            onClick={() => openRoutine(null)}
            className={`${deck.heroCta} w-full justify-center sm:w-auto`}
          >
            {t("exercise.library.createManual")}
          </button>
        </div>
      </header>

      {createdRoutine ? (
        <div
          role="status"
          className={`${deck.successBanner} mb-4 flex flex-wrap items-center justify-between gap-2`}
        >
          <span>
            {t("exercise.routine.successMessage", {
              date: createdRoutine.date ? formatLongDate(createdRoutine.date) : "",
            })}
          </span>
          <Link href="/dashboard/ejercicio/" className={deck.cardFooterLink}>
            {t("exercise.routine.successLink")}
            <span aria-hidden="true">→</span>
          </Link>
        </div>
      ) : null}
      {catalogMessage ? (
        <p role="status" className={`${deck.successBanner} mb-4`}>
          {catalogMessage}
        </p>
      ) : null}

      <DeckCard
        title={t("exercise.library.filtersTitle")}
        hint={t("exercise.library.filtersHint")}
        meta={
          data !== undefined ? (
            <span className={`${deck.countPill} shrink-0`}>{resultsCountLabel}</span>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="library-search" className={LABEL_CLASS}>
              {t("exercise.library.searchLabel")}
            </label>
            <input
              id="library-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("exercise.library.searchPlaceholder")}
              className={FIELD_CLASS}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="library-muscle" className={LABEL_CLASS}>
                {t("exercise.library.filterMuscle")}
              </label>
              <select
                id="library-muscle"
                value={muscle}
                onChange={(event) => setMuscle(event.target.value)}
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.library.allMuscles")}</option>
                {MUSCLE_TOKENS.map((token) => (
                  <option key={token} value={token}>
                    {muscleLabel(token)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="library-equipment" className={LABEL_CLASS}>
                {t("exercise.library.filterEquipment")}
              </label>
              <select
                id="library-equipment"
                value={equipment}
                onChange={(event) => setEquipment(event.target.value)}
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.library.allEquipment")}</option>
                {EQUIPMENT_TOKENS.map((token) => (
                  <option key={token} value={token}>
                    {equipmentLabel(token)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="library-level" className={LABEL_CLASS}>
                {t("exercise.library.filterLevel")}
              </label>
              <select
                id="library-level"
                value={level}
                onChange={(event) => setLevel(event.target.value)}
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.library.allLevels")}</option>
                {LEVEL_TOKENS.map((token) => (
                  <option key={token} value={token}>
                    {levelLabel(token)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="library-category" className={LABEL_CLASS}>
                {t("exercise.library.filterCategory")}
              </label>
              <select
                id="library-category"
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.library.allCategories")}</option>
                {CATEGORY_TOKENS.map((token) => (
                  <option key={token} value={token}>
                    {categoryLabel(token)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-hair bg-card p-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-instrument">
                {t("exercise.library.homeOnly")}
              </p>
              <p className="mt-0.5 text-[11px] leading-4 text-muted">
                {t("exercise.library.homeOnlyHint")}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={homeOnly}
              aria-label={t("exercise.library.homeOnly")}
              onClick={() => setHomeOnly((current) => !current)}
              className="inline-flex h-11 w-12 shrink-0 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
            >
              <span
                aria-hidden="true"
                className={`flex h-6 w-11 items-center rounded-full border px-0.5 transition-colors ${
                  homeOnly
                    ? "justify-end border-signal/60 bg-signal/25"
                    : "justify-start border-hair bg-deck"
                }`}
              >
                <span
                  className={`h-4 w-4 rounded-full transition-colors ${
                    homeOnly ? "bg-signal" : "bg-muted"
                  }`}
                />
              </span>
            </button>
          </div>

          <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-hair bg-card p-3">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(event) => setIncludeInactive(event.target.checked)}
              aria-label={t("exercise.library.includeInactive")}
              className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-signal)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
            />
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-instrument">
                {t("exercise.library.includeInactive")}
              </span>
              <span className="mt-0.5 block text-[11px] leading-4 text-muted">
                {t("exercise.library.includeInactiveHint")}
              </span>
            </span>
          </label>

          {activeFilters.length > 0 ? (
            <div
              role="group"
              aria-label={t("exercise.library.activeFilters")}
              className="flex flex-wrap items-center gap-2"
            >
              {activeFilters.map((filter) => (
                <span
                  key={filter.key}
                  className="inline-flex min-h-11 items-center gap-1 rounded-full border border-hair bg-card pl-3 pr-1 text-xs text-instrument-dim"
                >
                  <span>{filter.label}</span>
                  <button
                    type="button"
                    onClick={filter.remove}
                    aria-label={t("exercise.library.removeFilter", {
                      filter: filter.label,
                    })}
                    className="inline-flex h-11 w-11 items-center justify-center rounded-full text-muted transition-colors hover:bg-hair hover:text-instrument focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
                  >
                    <CloseSmallIcon className="h-3.5 w-3.5" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={clearFilters}
                className={`${deck.ghostButton} min-h-11`}
              >
                {t("exercise.library.clearFilters")}
              </button>
            </div>
          ) : null}
        </div>
      </DeckCard>

      <div className="mt-5" aria-live="polite">
        {showLoading ? (
          <CatalogSkeleton />
        ) : showError ? (
          <div className="space-y-2">
            <SectionError
              message={t("exercise.library.loadFailed")}
              onRetry={() => void refetch()}
            />
            <p className="text-xs text-muted">{t("exercise.library.loadFailedHint")}</p>
          </div>
        ) : exercises.length === 0 ? (
          <DeckEmptyState
            icon={<DumbbellIcon className="h-5 w-5" />}
            title={
              hasActiveFilters
                ? t("exercise.library.emptyResultsTitle")
                : t("exercise.library.emptyCatalogTitle")
            }
            hint={
              hasActiveFilters
                ? t("exercise.library.emptyResultsHint")
                : t("exercise.library.emptyCatalogHint")
            }
          />
        ) : (
          <section aria-labelledby="library-results-title">
            <div className="mb-2.5 flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <h2
                  id="library-results-title"
                  className="font-display text-xl font-semibold tracking-[-0.01em] text-instrument"
                >
                  {t("exercise.library.resultsTitle")}
                </h2>
              </div>
            </div>
            <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {exercises.map((exercise) => (
                <li key={exercise.id} className="min-w-0">
                  <CatalogCard
                    exercise={exercise}
                    onOpen={(selected) => setSelectedExercise(selected)}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {selectedExercise ? (
        <ExerciseDetailModal
          exercise={selectedExercise}
          onClose={() => setSelectedExercise(null)}
          onUseInRoutine={(exercise) => openRoutine(exercise)}
          onCreateManual={() => openRoutine(null)}
          onEdit={(exercise) => {
            setSelectedExercise(null);
            setFormStateForEdit(exercise);
          }}
          onUpdated={handleCatalogUpdated}
          onDeleted={handleCatalogDeleted}
        />
      ) : null}

      {catalogForm ? (
        <ExerciseCatalogFormModal
          mode={catalogForm.mode}
          exercise={catalogForm.exercise}
          onClose={() => setCatalogForm(null)}
          onSaved={handleCatalogSaved}
        />
      ) : null}

      {routineDraft ? (
        <RoutineCreateModal
          initialExercise={routineDraft.initialExercise}
          catalog={exercises}
          defaultDate={routineDraft.date}
          onClose={() => setRoutineDraft(null)}
          onCreated={handleRoutineCreated}
        />
      ) : null}

      <footer
        aria-label={t("exercise.credit.ariaLabel")}
        className="mt-6 rounded-xl border border-hair bg-panel/50 p-4 text-xs leading-5 text-muted"
      >
        <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
          {t("exercise.credit.title")}
        </p>
        <p className="mt-1.5">{t("exercise.credit.source")}</p>
        <p className="mt-1">{t("exercise.credit.images")}</p>
        <a
          href="https://github.com/yuhonas/free-exercise-db"
          target="_blank"
          rel="noreferrer noopener"
          aria-label={t("exercise.credit.repoAria")}
          className="mt-2 inline-flex min-h-11 items-center gap-1.5 font-semibold text-signal transition-colors hover:text-signal-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
        >
          {t("exercise.credit.repoLink")}
          <span aria-hidden="true">↗</span>
        </a>
        <Link
          href="/dashboard/ejercicio/perfil/"
          className="mt-2 ml-4 inline-flex min-h-11 items-center gap-1.5 font-semibold text-signal transition-colors hover:text-signal-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
        >
          {t("exercise.credit.fullCredits")}
        </Link>
      </footer>
    </div>
  );
}
