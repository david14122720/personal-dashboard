/**
 * Canonical SWR keys: exactly one per backend endpoint, shared by every screen.
 *
 * SWR dedupes requests by key, so two screens that read the same endpoint under
 * different keys pay for the same response twice. Each endpoint below owns one
 * key string here; feature modules import it and re-export their historical
 * name as an alias, so callers keep compiling while the cache sees a single
 * entry (`useSubscriptions` in `lib/api/finance.ts` and
 * `lib/api/dashboard.ts`, `useHabitsToday`/`useGoals`/`useEvents` in
 * `lib/api/productivity.ts` and `lib/api/dashboard.ts`).
 *
 * The strings deliberately keep their original feature prefix: broad prefix
 * invalidation lives in components outside this module and must keep reaching
 * these reads — `components/settings/SubscriptionsSection.tsx` revalidates
 * `finance/*` and `dashboard/*` after a write, and
 * `components/productivity/ProductivityForms.tsx` revalidates `productivity/*`.
 */

/** `GET /subscriptions?shape=brief` — dashboard widgets, finance screen and settings. */
export const SUBSCRIPTIONS_KEY = "finance/subscriptions";

/** `GET /categories?shape=brief&include_archived=true` — history/read views
 * (movement names, pie, charts, compare) so archived categories keep names. */
export const HISTORY_CATEGORIES_KEY = "finance/categories-history";

/** `GET /habits/today` — dashboard «Hoy», shell rail count and productivity screens. */
export const HABITS_TODAY_KEY = "productivity/habits-today";

/** `GET /goals?shape=brief` — dashboard goal widget and productivity/report screens. */
export const GOALS_KEY = "productivity/goals";

/** `GET /events?shape=brief` unbounded: the one owned list every screen reads. */
export const EVENTS_KEY = "productivity/events";

/** Canonical key for `GET /events?shape=brief`; optional RFC 3339 bounds stay
 * in the key so each range keeps its own cache entry. */
export function eventsKey(from: string | null, to: string | null): string {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return qs ? `${EVENTS_KEY}?${qs}` : EVENTS_KEY;
}

/** True when an SWR cache key belongs to `canonical`: the bare key or one of
 * its query variants (`events?from=…&to=…`). Retry handlers use it to
 * revalidate every cached variant of a read without matching unrelated keys. */
export function isEndpointKey(key: unknown, canonical: string): boolean {
  return typeof key === "string" && (key === canonical || key.startsWith(`${canonical}?`));
}
