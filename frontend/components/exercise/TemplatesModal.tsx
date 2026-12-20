"use client";

import { useId, useState } from "react";
import { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  createExerciseWorkoutFromTemplate,
  useExerciseTemplates,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import { isYmd, toFiniteNumber } from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";
import { CalendarIcon } from "./ExerciseIcons";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

export default function TemplatesModal({
  defaultDate,
  onClose,
  onCreated,
}: {
  defaultDate: string;
  onClose: () => void;
  onCreated: (workout: ExerciseWorkoutWire) => void | Promise<void>;
}) {
  const uid = useId().replace(/:/g, "");
  const { data, error, isLoading, mutate: refetch } = useExerciseTemplates();
  const [dates, setDates] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const templates = Array.isArray(data) ? data : [];
  const showLoading = isLoading && data === undefined;
  const showError = Boolean(error) && data === undefined && !showLoading;

  async function handleCreate(template: ExerciseWorkoutWire): Promise<void> {
    if (pending) return;
    setErrorMessage(null);
    const date = (dates[template.id] ?? defaultDate).trim();
    if (!isYmd(date)) {
      setErrorMessage(t("exercise.routineManage.templateDateInvalid"));
      return;
    }
    setPending(template.id);
    try {
      const created = await createExerciseWorkoutFromTemplate(template.id, date);
      await onCreated(created);
      onClose();
    } catch (err) {
      setErrorMessage(
        serverMessage(err, t("exercise.routineManage.templateCreateFailed")),
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <ExerciseModal
      title={t("exercise.routineManage.templatesTitle")}
      subtitle={t("exercise.routineManage.templatesSubtitle")}
      onClose={onClose}
      panelClassName="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        {errorMessage ? (
          <p role="alert" className={deck.alertBanner}>
            {errorMessage}
          </p>
        ) : null}

        {showLoading ? (
          <div
            role="status"
            aria-label={t("exercise.routineManage.templatesLoading")}
            aria-busy="true"
            className="space-y-3"
          >
            <div className="h-24 animate-pulse rounded-lg border border-hair bg-card motion-reduce:animate-none" />
            <div className="h-24 animate-pulse rounded-lg border border-hair bg-card motion-reduce:animate-none" />
          </div>
        ) : showError ? (
          <div className="space-y-2">
            <SectionError
              message={t("exercise.routineManage.templatesLoadFailed")}
              onRetry={() => void refetch()}
            />
          </div>
        ) : templates.length === 0 ? (
          <DeckEmptyState
            icon={<CalendarIcon className="h-5 w-5" />}
            title={t("exercise.routineManage.templatesEmptyTitle")}
            hint={t("exercise.routineManage.templatesEmptyHint")}
          />
        ) : (
          <ul className="flex flex-col gap-3">
            {templates.map((template) => {
              const itemCount = Array.isArray(template.items) ? template.items.length : 0;
              const minutes = toFiniteNumber(
                template.planned_minutes ?? template.estimated_minutes,
              );
              const dateValue = dates[template.id] ?? defaultDate;
              const dateId = `${uid}-template-${template.id}-date`;
              return (
                <li
                  key={template.id}
                  aria-label={template.title}
                  className="rounded-lg border border-hair bg-card p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-semibold text-instrument">
                        {template.title}
                      </p>
                      <p className="mt-0.5 flex flex-wrap gap-x-2 gap-y-1 text-xs leading-4 text-muted">
                        {template.focus?.trim() ? <span>{template.focus.trim()}</span> : null}
                        {minutes !== null ? (
                          <span>{t("exercise.minutesShort", { n: Math.round(minutes) })}</span>
                        ) : null}
                        <span>
                          {itemCount === 1
                            ? t("exercise.routineManage.templateItemsCountOne")
                            : t("exercise.routineManage.templateItemsCount", { n: itemCount })}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <label htmlFor={dateId} className={LABEL_CLASS}>
                        {t("exercise.routineManage.templateDateLabel")}
                      </label>
                      <input
                        id={dateId}
                        type="date"
                        value={dateValue}
                        onChange={(event) =>
                          setDates((current) => ({
                            ...current,
                            [template.id]: event.target.value,
                          }))
                        }
                        className={FIELD_CLASS}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCreate(template)}
                      disabled={pending !== null}
                      aria-busy={pending === template.id}
                      className={`${deck.signalAction} min-h-11 justify-center`}
                    >
                      {pending === template.id
                        ? t("exercise.routineManage.templateCreating")
                        : t("exercise.routineManage.templateCreate")}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex justify-end border-t border-hair pt-4">
          <button
            type="button"
            onClick={onClose}
            disabled={pending !== null}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.common.close")}
          </button>
        </div>
      </div>
    </ExerciseModal>
  );
}
