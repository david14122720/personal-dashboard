"use client";

import Link from "next/link";
import { memo, useEffect, useState } from "react";
import { useSWRConfig } from "swr";
import AppShell from "@/components/layout/AppShell";
import WidgetToggle from "@/components/ui/WidgetToggle";
import DashboardKpis from "@/components/dashboard/DashboardKpis";
import DeckCard from "@/components/dashboard/DeckCard";
import { SectionError, SectionSkeleton } from "@/components/dashboard/SectionStates";
import ExpensePieSection from "@/components/dashboard/ExpensePieSection";
import TotalTrendSection from "@/components/dashboard/TotalTrendSection";
import GoalProgress from "@/components/dashboard/widgets/GoalProgress";
import MovementsSnapshot from "@/components/dashboard/widgets/MovementsSnapshot";
import PendingTasks from "@/components/dashboard/widgets/PendingTasks";
import TodayHabits from "@/components/dashboard/widgets/TodayHabits";
import UpcomingEvents from "@/components/dashboard/widgets/UpcomingEvents";
import UpcomingPayments from "@/components/dashboard/widgets/UpcomingPayments";
import UpcomingSubs from "@/components/dashboard/widgets/UpcomingSubs";
import {
  buildNextLayout,
  isWidgetVisible,
  ME_KEY,
  resolveDashboardLayout,
  useAccounts,
  usePreferences,
  useUpdateLayout,
  type DashboardLayout,
} from "@/lib/api/dashboard";
import {
  useHistoryCategories,
  useMovementsSummary,
  useSubscriptions as useFinanceSubscriptions,
} from "@/lib/api/finance";
import { SUBSCRIPTIONS_KEY } from "@/lib/api/keys";
import { formatMoney } from "@/lib/api/money";
import { t } from "@/lib/i18n";
import { toMonthlyCost } from "@/lib/dashboard/transforms";
import {
  currentPeriodRange,
  formatMovementDate,
  isPaidThisCycle,
  toAccountCards,
  toSummaryExpenseSlices,
  toSummaryExpenseTotal,
  toTotalBalance,
  todayInBogota,
} from "@/lib/finance/finance";

/**
 * Dashboard home container. Home-level SWR reads fire in parallel and coercion
 * happens at the boundary; `components/ui/*` stay pure. The cycle KPI reads the
 * server summary for the current month (`GET /movements/summary`, S1) and joins
 * its category ids to the `finance/categories-history` read; the other tiles keep their
 * `finance/*` and `dashboard/*` keys (accounts, preferences, subscriptions,
 * habits). No write path. The two movement chart sections keep their lazily
 * mounted panels, and the app-only widgets (tareas, eventos, metas,
 * personalizar) stay below the design's six cards so nothing was removed.
 */

/** Honest sub-header pill: it only claims live sync when every page read
 * finished without error. */

/**
 * S10 re-render boundary. `layoutOverride` (widget visibility) is local to this
 * container and used to re-render the whole page on every toggle, even though
 * the KPI row and the two chart panels never read it. They are memoized on the
 * values they receive, so a toggle no longer re-renders them while a real read
 * still does. The KPI row takes flat primitives because `DashboardKpis` needs
 * four nested objects: building them here would defeat the shallow comparison,
 * so they are built inside the memoized row instead.
 */
const DashboardKpiRow = memo(function DashboardKpiRow({
  currency,
  accountCount,
  accountsFooter,
  subsDisplay,
  subsFooter,
  balanceDisplay,
  balanceFooter,
  cycleDisplay,
  cycleFooter,
  cycleTone,
}: {
  currency: string;
  accountCount: number;
  accountsFooter: string;
  subsDisplay: string;
  subsFooter: string;
  balanceDisplay: string;
  balanceFooter: string;
  cycleDisplay: string;
  cycleFooter: string;
  cycleTone: "ok" | "empty" | "loading" | "error";
}) {
  return (
    <DashboardKpis
      accounts={{
        count: String(accountCount),
        unit: t("dashboard.kpiAccountsUnit"),
        footer: accountsFooter,
      }}
      subscriptions={{ display: subsDisplay, currency, footer: subsFooter }}
      balance={{ display: balanceDisplay, footer: balanceFooter }}
      cycleSpend={{ display: cycleDisplay, currency, footer: cycleFooter, tone: cycleTone }}
    />
  );
});
const MemoTotalTrendSection = memo(TotalTrendSection);
const MemoExpensePieSection = memo(ExpensePieSection);

export default function DashboardHome() {
  const { mutate } = useSWRConfig();
  const [layoutOverride, setLayoutOverride] = useState<DashboardLayout | null>(null);
  // Render the mobile status-row date after mount so the statically exported
  // HTML never disagrees with the client clock (same rule as the shell pill).
  const [todayLabel, setTodayLabel] = useState("");
  useEffect(() => {
    setTodayLabel(formatMovementDate(todayInBogota()));
  }, []);

  const accounts = useAccounts();
  const prefs = usePreferences();
  // KPI-only finance reads (same SWR keys as the chart sections below).
  const financeSubs = useFinanceSubscriptions();
  // Current-cycle aggregate only: the server summary applies the single-currency
  // rule and excludes transfers from the sums, so the tile never aggregates the
  // whole ledger in the browser (S1). The ledger reads stay in the widgets.
  const cycleRange = currentPeriodRange("month");
  const cycleSummary = useMovementsSummary({ ...cycleRange, group: "month" });
  const categories = useHistoryCategories();
  const updateLayout = useUpdateLayout();
  const baseLayout = resolveDashboardLayout(prefs.data);
  const layout = layoutOverride ?? baseLayout;
  const visible = (id: string) => isWidgetVisible(layout, id);
  const toggle = (id: string, v: boolean) => {
    const next = buildNextLayout(layout, id, v);
    setLayoutOverride(next);
    void updateLayout(next);
  };
  /** Every read whose failure puts the KPI row in its error state:
   * `useAccounts` (`dashboard/accounts`), `usePreferences` (`dashboard/me`)
   * and `useSubscriptions` (`finance/subscriptions`). The row's `Reintentar`
   * revalidates exactly these — a prefix walk over `dashboard/` would be a
   * no-op for a failed subscriptions read (JD item 6). */
  const retryKpiRow = () => {
    void mutate("dashboard/accounts");
    void mutate(ME_KEY);
    void mutate(SUBSCRIPTIONS_KEY);
  };


  const kpiLoading = Boolean(accounts.isLoading || financeSubs.isLoading || prefs.isLoading);
  const kpiError = Boolean(accounts.error || financeSubs.error || prefs.error);

  const locale = prefs.data?.preferences.locale ?? "es-CO";
  const currency = prefs.data?.preferences.currency_code ?? "COP";
  const fmt = (value: string | number | null | undefined) =>
    formatMoney(value, { locale, currency });

  // The accounts list endpoint already hides archived rows server-side
  // (`NOT is_archived`), so its length is the non-archived account count.
  const accountsList = accounts.data ?? [];
  const accountNames = accountsList.map((account) => account.name);
  const accountsFooter =
    accountNames.length === 0
      ? t("dashboard.kpiAccountsEmpty")
      : accountNames.length <= 3
        ? accountNames.join(", ")
        : `${accountNames.slice(0, 3).join(", ")} ${t("dashboard.kpiAccountsMore", {
            n: accountNames.length - 3,
          })}`;

  // Same-currency rule as Finanzas: `toMonthlyCost` applies frequency factors
  // only and performs no currency conversion, so a foreign-currency
  // subscription would silently mix currencies into one total. Exclude it and
  // state the exclusion (never convert).
  const subsInCurrency = (financeSubs.data ?? []).filter((sub) => sub.currency === currency);
  const excludedSubs = (financeSubs.data ?? []).length - subsInCurrency.length;
  const monthlyCost = toMonthlyCost(subsInCurrency);
  const today = todayInBogota();
  const pendingCharges = (financeSubs.data ?? []).filter(
    (sub) =>
      sub.is_active === true &&
      sub.next_billing_on !== null &&
      sub.next_billing_on !== undefined &&
      !isPaidThisCycle(
        { last_paid_on: sub.last_paid_on ?? null, next_billing_on: sub.next_billing_on },
        today,
      ),
  ).length;
  const subsPendingCopy =
    pendingCharges === 0
      ? t("dashboard.kpiSubsNone")
      : pendingCharges === 1
        ? t("dashboard.kpiSubsPendingOne")
        : t("dashboard.kpiSubsPending", { n: pendingCharges });
  const subsFooter =
    excludedSubs > 0
      ? `${subsPendingCopy} · ${t("dashboard.kpiBalanceExcluded", { n: excludedSubs })}`
      : subsPendingCopy;

  const accountCards = toAccountCards(accounts.data);
  const totalBalance = toTotalBalance(accountCards, currency);
  const excludedAccounts = accountCards.filter((account) => account.currency !== currency).length;
  const balanceFooter =
    excludedAccounts > 0
      ? `${t("dashboard.kpiBalanceFooter", { currency })} · ${t("dashboard.kpiBalanceExcluded", {
          n: excludedAccounts,
        })}`
      : t("dashboard.kpiBalanceFooter", { currency });

  // Current-cycle spend (natural month, same window the chart defaults to).
  // The chips are the real categories, truncated to two plus an honest `+N más`
  // marker so the decomposition never silently drops a real category (the KPI
  // keeps summing all of them).
  const cycleSpend = toSummaryExpenseTotal(cycleSummary.data);
  const cycleSlices = toSummaryExpenseSlices(cycleSummary.data, categories.data);
  const cycleChips = cycleSlices
    .slice(0, 2)
    .map((slice) => t("dashboard.kpiCycleChip", { name: slice.name, amount: fmt(slice.value) }));
  const hiddenCycleChips = Math.max(0, cycleSlices.length - cycleChips.length);
  const cycleTone: "ok" | "empty" | "loading" | "error" = cycleSummary.error
    ? "error"
    : cycleSummary.isLoading
      ? "loading"
      : cycleSpend === 0
        ? "empty"
        : "ok";
  const cycleFooter =
    cycleTone === "error"
      ? t("dashboard.kpiCycleSpendUnavailable")
      : cycleTone === "loading"
        ? t("common.loading")
        : cycleTone === "empty"
          ? t("dashboard.kpiCycleSpendEmpty")
          : cycleChips.length > 0
            ? hiddenCycleChips > 0
              ? `${cycleChips.join(" + ")} ${t("dashboard.kpiCycleMore", { n: hiddenCycleChips })}`
              : cycleChips.join(" + ")
            : t("dashboard.kpiCycleSpendUncategorized");

  const customizeRows = [
    { id: "upcoming-payments", label: t("dashboard.upcomingPayments") },
    { id: "pending-tasks", label: t("dashboard.pendingTasks") },
    { id: "upcoming-events", label: t("dashboard.upcomingEvents") },
    { id: "goal-progress", label: t("dashboard.goalProgress") },
  ];

  // S10: the KPI row receives only displayed strings/counts, so a local layout
  // toggle leaves them equal and the memoized row skips the render; every real
  // read still changes at least one of them.
  const accountCount = accountsList.length;
  const balanceDisplay = fmt(totalBalance);
  const subsDisplay = fmt(monthlyCost);
  const cycleDisplay = cycleTone === "error" || cycleTone === "loading" ? "—" : fmt(cycleSpend);

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        {/* Mobile prototype status row (`dashboard-mobile.html:7`): sync pill +
            real Bogotá date. The date stays out of the desktop branch (`md:hidden`)
            because the shell's topbar date pill is the desktop affordance. */}
        <div className="flex items-center justify-between gap-3 md:order-2 md:justify-end">
          <p className="text-xs text-muted md:hidden">{todayLabel}</p>
        </div>
        <div className="flex items-start justify-between gap-3 md:order-1 md:w-full">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold tracking-tight text-instrument">
              {t("dashboard.overviewTitle")}
            </h1>
            <p className="mt-0.5 text-sm text-muted">{t("dashboard.overviewSubtitle")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Link
              href="/dashboard/finance/"
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-signal px-4 font-display text-sm font-semibold text-deck transition-colors hover:bg-signal-soft"
            >
              {t("dashboard.logActivity")}
            </Link>
          </div>
        </div>
      </section>

      {kpiLoading ? (
        <SectionSkeleton />
      ) : kpiError ? (
        <SectionError onRetry={retryKpiRow} />
      ) : (
        <DashboardKpiRow
          currency={currency}
          accountCount={accountCount}
          accountsFooter={accountsFooter}
          subsDisplay={subsDisplay}
          subsFooter={subsFooter}
          balanceDisplay={balanceDisplay}
          balanceFooter={balanceFooter}
          cycleDisplay={cycleDisplay}
          cycleFooter={cycleFooter}
          cycleTone={cycleTone}
        />
      )}

      {/* Design order (dashboard-mobile.html): chart, donut, movements, habits,
          subscriptions, payments. The column wrappers become `display:contents`
          below `lg`, so the `order-*` classes of each card drive that single
          stack; from `lg` the wrappers are the two independent 7/5 columns. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start lg:gap-6">
        <div className="max-lg:contents lg:col-span-7 lg:space-y-6">
          <MemoTotalTrendSection className="order-1" />
          <MovementsSnapshot className="order-3" />
          <TodayHabits className="order-4" />
        </div>
        <div className="max-lg:contents lg:col-span-5 lg:space-y-6">
          <MemoExpensePieSection className="order-2" />
          <UpcomingSubs className="order-5" />
          {visible("upcoming-payments") ? (
            <UpcomingPayments
              className="order-6"
              action={
                <WidgetToggle
                  id="upcoming-payments"
                  visible
                  onToggle={(v) => toggle("upcoming-payments", v)}
                />
              }
            />
          ) : null}
        </div>
      </div>

      {/* App-only widgets the design does not have. They keep their real
          visibility switches and are grouped below the design's six cards. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {visible("pending-tasks") ? (
          <DeckCard
            title={t("dashboard.pendingTasks")}
            hint={t("dashboard.pendingTasksHint")}
            className="col-span-12 lg:col-span-5"
            action={
              <WidgetToggle
                id="pending-tasks"
                visible
                onToggle={(v) => toggle("pending-tasks", v)}
              />
            }
          >
            <PendingTasks />
          </DeckCard>
        ) : null}
        {visible("upcoming-events") ? (
          <DeckCard
            title={t("dashboard.upcomingEvents")}
            hint={t("dashboard.upcomingEventsHint")}
            className="col-span-12 lg:col-span-5"
            action={
              <WidgetToggle
                id="upcoming-events"
                visible
                onToggle={(v) => toggle("upcoming-events", v)}
              />
            }
          >
            <UpcomingEvents />
          </DeckCard>
        ) : null}
        {visible("goal-progress") ? (
          <DeckCard
            title={t("dashboard.goalProgress")}
            hint={t("dashboard.goalProgressHint")}
            className="col-span-12 lg:col-span-5"
            action={
              <WidgetToggle
                id="goal-progress"
                visible
                onToggle={(v) => toggle("goal-progress", v)}
              />
            }
          >
            <GoalProgress />
          </DeckCard>
        ) : null}
        <DeckCard
          title={t("dashboard.customize")}
          hint={t("dashboard.customizeHint")}
          className="col-span-12"
        >
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {customizeRows.map((row) => (
              <li
                key={row.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-hair px-3 py-2"
              >
                <span className="truncate text-sm">{row.label}</span>
                <WidgetToggle id={row.id} visible={visible(row.id)} onToggle={(v) => toggle(row.id, v)} />
              </li>
            ))}
          </ul>
        </DeckCard>
      </div>

      <footer className="border-t border-hair py-5 text-center text-xs text-faint">
        <p>{t("dashboard.footerLine")}</p>
      </footer>
    </div>
  );
}

export function DashboardHomeShell() {
  return (
    <AppShell>
      <DashboardHome />
    </AppShell>
  );
}
