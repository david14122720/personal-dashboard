"use client";

import { useSyncExternalStore } from "react";
import { todayInBogota } from "@/lib/exercise/exercise";
import { msUntilNextBogotaMidnight } from "@/lib/time/bogota";

type Listener = () => void;

const listeners = new Set<Listener>();
let midnightTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function scheduleMidnight(): void {
  if (midnightTimer !== null) {
    clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  if (listeners.size === 0) return;
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    emit();
    scheduleMidnight();
  }, msUntilNextBogotaMidnight());
}

function onVisibilityChange(): void {
  // Background tabs can throttle timers and sleep past midnight; resync on
  // every visibility change and re-arm the midnight boundary.
  emit();
  scheduleMidnight();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    scheduleMidnight();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (midnightTimer !== null) {
        clearTimeout(midnightTimer);
        midnightTimer = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    }
  };
}

/**
 * Bogotá "today" without a mount effect or hydration mismatch: the static
 * export renders `null` (the loading skeleton) and the client resolves the
 * real calendar day right after hydration. The snapshot refreshes at Bogotá
 * midnight and whenever the document becomes visible again.
 */
export function useTodayBogota(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => todayInBogota(),
    () => null,
  );
}
