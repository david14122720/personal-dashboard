/**
 * Dashboard read layer: typed fetchers over `apiGet` plus SWR hooks.
 *
 * Money stays a decimal string on the wire; coercion happens in
 * `lib/dashboard/transforms.ts` at the container boundary — never here
 * and never inside UI components.
 */

import useSWR, { useSWRConfig, type SWRConfiguration } from "swr";
import { apiGet, apiPatch } from "@/lib/api/client";
import {
  GOALS_KEY,
  HABITS_TODAY_KEY,
  SUBSCRIPTIONS_KEY,
  eventsKey as canonicalEventsKey,
} from "@/lib/api/keys";

export type { NotificationItem } from "@/lib/dashboard/transforms";

export interface NetWorthEntryWire {
  currency: string;
  assets: string | number;
  /** Equal to `assets`: patrimonio is assets-only (W1 removed the card
   * liability leg and the always-zero `debts` key). */
  net_worth: string | number;
}

export interface NetWorthWire {
  per_currency: NetWorthEntryWire[];
}

export interface HabitTodayWire {
  habit_id: string;
  name: string;
  habit_frequency: string;
  days_of_week: number[];
  current_streak: number;
  today_status: string;
}

/** Account as served by `GET /accounts`: no type and no credit-card field
 * (W1 of 2026-10-04-accounts-transfers-login-calendar, migration 0016). */
export interface AccountWire {
  id: string;
  name: string;
  currency: string;
  balance: string | number;
}

export type DashboardWidgetType = "metric" | "chart" | "list" | "ledger" | "heatmap";
export type DashboardWidgetSize = "sm" | "md" | "lg";

export interface DashboardWidgetPref {
  id: string;
  type: DashboardWidgetType;
  order: number;
  size: DashboardWidgetSize;
}

export interface DashboardLayout {
  widgets: DashboardWidgetPref[];
}

/** Default 4-widget layout (first run / empty / invalid → all visible). Order per the 2026-10-03 delta spec. */
export const DEFAULT_DASHBOARD_LAYOUT: DashboardLayout = {
  widgets: [
    { id: "upcoming-payments", type: "list", order: 20, size: "lg" },
    { id: "pending-tasks", type: "list", order: 22, size: "md" },
    { id: "upcoming-events", type: "list", order: 23, size: "md" },
    { id: "goal-progress", type: "chart", order: 30, size: "md" },
  ],
};

export interface PreferencesWire {
  currency_code: string;
  locale: string;
  timezone?: string | null;
  dashboard_layout?: DashboardLayout | null;
}

/** Cache key for `GET /me`. Exported so the session gate and the preferences
 * store (and the optimistic layout patch) share one entry instead of drifting
 * into two strings that look alike. */
export const ME_KEY = "dashboard/me";

export interface MeWire {
  /** Identity fields of the `MeResponse` payload. Optional because an
   * optimistic/direct `PATCH /me/preferences` response carries only
   * `preferences`; the session gate seeds the full body it already probed. */
  id?: string;
  email?: string;
  display_name?: string;
  preferences: PreferencesWire;
}

/** Exact envelope for `PATCH /me/preferences` (`deny_unknown_fields` → 422 otherwise). */
export interface PatchPreferencesBody {
  dashboard_layout: DashboardLayout;
}

const config: SWRConfiguration = { revalidateOnFocus: false };

export function useNetWorth() {
  return useSWR<NetWorthWire>("dashboard/net-worth", () => apiGet<NetWorthWire>("/net-worth"), config);
}

/** Historical name for the canonical `GET /habits/today` key: the dashboard
 * widget and the productivity screen now share one cache entry, so this alias
 * is the same string as `lib/api/productivity.ts` `HABITS_TODAY_KEY`. */
export const DASHBOARD_HABITS_TODAY_KEY = HABITS_TODAY_KEY;

export function useHabitsToday() {
  return useSWR<HabitTodayWire[]>(
    HABITS_TODAY_KEY,
    () => apiGet<HabitTodayWire[]>("/habits/today"),
    config,
  );
}

// NOTE: range history (`habits-history`) lives in lib/api/productivity.ts
// (`useHabitsHistory`); do not duplicate the hook here.

export function useAccounts() {
  return useSWR<AccountWire[]>(
    "dashboard/accounts",
    () => apiGet<AccountWire[]>("/accounts?shape=brief"),
    config,
  );
}

/** Preferences options: `revalidateIfStale: false` is what makes the S6 seed
 * real. With stale-while-revalidate left on (the default), a mount that already
 * has cached `/me` data still schedules a background refetch one frame later,
 * so a navigation would paint from the gate's seed and then pay exactly the
 * duplicate request the seed exists to remove. Mounting with no cached value
 * still fetches, because SWR revalidates whenever `data` is undefined — so a
 * failed probe keeps the shell's own fetch and its retry, and an explicit
 * `mutate(..., { revalidate: true })` still bypasses this. */
const preferencesConfig: SWRConfiguration = { ...config, revalidateIfStale: false };

export function usePreferences() {
  return useSWR<MeWire>(ME_KEY, () => apiGet<MeWire>("/me"), preferencesConfig);
}

/* -- p8-home-pagos PR2: wires + hooks SWR (montos string|number, coercion solo en transforms) -- */

export interface SubscriptionWire { id: string; name: string; price?: string | number | null; is_active?: boolean | null; next_billing_on?: string | null; frequency?: string | null; }
export interface TaskWire { id: string; title: string; status?: string | null; priority?: string | null; due_date?: string | null; goal_id?: string | null; }
export interface EventWire { id: string; title: string; kind: string; starts_at: string; ends_at?: string | null; }
export interface GoalWire { id: string; name?: string | null; progress?: number | null; status?: string | null; }

/* Visibility-gated aliases over the canonical keys in `lib/api/keys.ts`:
 * `null` keeps SWR idle when a widget is hidden, and a visible widget now
 * shares the finance/productivity cache entry instead of a second copy. */
export const subscriptionsKey = (v: boolean): string | null => (v ? SUBSCRIPTIONS_KEY : null);
export const tasksKey = (view: string | null, v: boolean): string | null => (!v ? null : view ? `dashboard/tasks?view=${view}` : "dashboard/tasks");
export function eventsKey(from: string | null, to: string | null, v: boolean): string | null {
  return v ? canonicalEventsKey(from, to) : null;
}
export const goalsKey = (v: boolean): string | null => (v ? GOALS_KEY : null);

export function resolveDashboardLayout(me: MeWire | null | undefined): DashboardLayout {
  const w = me?.preferences?.dashboard_layout?.widgets;
  if (!Array.isArray(w) || w.length === 0) return DEFAULT_DASHBOARD_LAYOUT;
  return { widgets: w };
}
export const isWidgetVisible = (l: DashboardLayout | null | undefined, id: string): boolean =>
  !l ? true : l.widgets.some((w) => w.id === id);
export function buildNextLayout(cur: DashboardLayout, id: string, visible: boolean): DashboardLayout {
  if (visible && !isWidgetVisible(cur, id)) {
    const def = DEFAULT_DASHBOARD_LAYOUT.widgets.find((w) => w.id === id);
    if (!def) return cur;
    return { widgets: [...cur.widgets, def].sort((a, b) => a.order - b.order) };
  }
  if (!visible) return { widgets: cur.widgets.filter((w) => w.id !== id) };
  return cur;
}

/** Canonical `finance/subscriptions`: the finance screen reads the same row set. */
export function useSubscriptions(v = true) {
  const key = subscriptionsKey(v);
  return useSWR<SubscriptionWire[]>(key, () => apiGet<SubscriptionWire[]>("/subscriptions?shape=brief"), config);
}
export function useTasks(view: string | null, v = true) {
  const key = tasksKey(view, v);
  return useSWR<TaskWire[]>(key, () => apiGet<TaskWire[]>(view ? `/tasks?view=${view}&shape=brief` : "/tasks?shape=brief"), config);
}
export function useEvents(from: string | null, to: string | null, v = true) {
  const key = eventsKey(from, to, v);
  const p = new URLSearchParams();
  if (from) p.set("from", from);
  if (to) p.set("to", to);
  const qs = p.toString();
  return useSWR<EventWire[]>(key, () => apiGet<EventWire[]>(qs ? `/events?${qs}&shape=brief` : "/events?shape=brief"), config);
}
export function useGoals(v = true) {
  const key = goalsKey(v);
  return useSWR<GoalWire[]>(key, () => apiGet<GoalWire[]>("/goals?shape=brief"), config);
}
/** Optimistic `PATCH /me/preferences { dashboard_layout }` with rollback on 422. */
export function useUpdateLayout() {
  const { mutate } = useSWRConfig();
  return async (next: DashboardLayout): Promise<void> => {
    const key = ME_KEY;
    await mutate(key,
      async () => {
        const patched = await apiPatch<PreferencesWire>("/me/preferences", { dashboard_layout: next } satisfies PatchPreferencesBody);
        return { preferences: patched } as MeWire;
      },
      {
        optimisticData: (cur: MeWire | undefined) => ({ preferences: { ...(cur?.preferences ?? { currency_code: "COP", locale: "es-CO" }), dashboard_layout: next } } as MeWire),
        rollbackOnError: true,
        revalidate: true,
      });
  };
}
