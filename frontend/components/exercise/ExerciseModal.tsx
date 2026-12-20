"use client";

import { useEffect, useId, useRef } from "react";
import { useBodyScrollLock } from "@/components/ui/useBodyScrollLock";
import { t } from "@/lib/i18n";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function trapTabKey(event: KeyboardEvent, container: HTMLElement | null): void {
  if (!container) return;
  const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  const inside = active !== null && container.contains(active);
  if (event.shiftKey) {
    if (!inside || active === first) {
      event.preventDefault();
      last.focus();
    }
    return;
  }
  if (!inside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

function CloseIcon({ className }: { className?: string }) {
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

/**
 * Accessible centered modal for the Exercise module (detail + manual routine
 * builder): `role="dialog"`/`aria-modal`, initial focus inside, Tab trap,
 * Esc/backdrop/close button, body scroll lock and focus restoration.
 */
export default function ExerciseModal({
  title,
  subtitle,
  onClose,
  panelClassName,
  children,
}: {
  title: string;
  subtitle?: string | null;
  onClose: () => void;
  panelClassName?: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closedRef = useRef(false);
  const onCloseRef = useRef(onClose);

  useBodyScrollLock(true);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog) {
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      (focusables[0] ?? dialog).focus();
    }
    function close(): void {
      if (closedRef.current) return;
      closedRef.current = true;
      onCloseRef.current();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === "Tab") trapTabKey(event, dialogRef.current);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      opener?.focus();
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-3 sm:p-4"
      data-testid="exercise-modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`relative my-auto max-h-[calc(100dvh-1.5rem)] w-full max-w-lg overflow-y-auto overscroll-contain rounded-xl border border-hair bg-panel shadow-2xl focus:outline-none sm:max-h-[calc(100dvh-2rem)] ${
          panelClassName ?? ""
        }`}
      >
        <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-hair bg-panel/95 px-4 py-3 backdrop-blur-sm sm:px-5">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="break-words font-display text-lg font-semibold leading-6 tracking-[-0.01em] text-instrument"
            >
              {title}
            </h2>
            {subtitle ? (
              <p className="mt-0.5 break-words font-mono text-[11px] leading-4 text-muted">
                {subtitle}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("exercise.common.close")}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-hair bg-card text-muted transition-colors hover:border-hair-strong hover:text-instrument focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
          >
            <CloseIcon className="h-5 w-5" />
          </button>
        </div>
        <div className="p-4 sm:p-5">{children}</div>
      </div>
    </div>
  );
}
