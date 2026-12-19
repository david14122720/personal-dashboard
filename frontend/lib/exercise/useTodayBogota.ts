"use client";

import { useSyncExternalStore } from "react";
import { todayInBogota } from "@/lib/exercise/exercise";

const subscribe = () => () => {};

/**
 * Bogotá "today" without a mount effect or hydration mismatch: the static
 * export renders `null` (the loading skeleton) and the client resolves the
 * real calendar day right after hydration.
 */
export function useTodayBogota(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => todayInBogota(),
    () => null,
  );
}
