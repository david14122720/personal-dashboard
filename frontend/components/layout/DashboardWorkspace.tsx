"use client";

import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { normalizePathname, useDashboardPathname } from "./DashboardNavigation";
import { t } from "@/lib/i18n";

export { normalizePathname };

const DashboardHome = lazy(() => import("@/components/containers/DashboardHome"));
const FinanceScreens = lazy(() => import("@/components/containers/FinanceScreens"));
const CompareScreen = lazy(() => import("@/components/finance/CompareScreen"));
const ProductivityScreens = lazy(() => import("@/components/containers/ProductivityScreens"));
const HabitsDashboard = lazy(() => import("@/components/habits/HabitsDashboard"));
const ExerciseScreen = lazy(() => import("@/components/exercise/ExerciseScreen"));
const WeekScreen = lazy(() => import("@/components/exercise/WeekScreen"));
const HistoryScreen = lazy(() => import("@/components/exercise/HistoryScreen"));
const LibraryScreen = lazy(() => import("@/components/exercise/LibraryScreen"));
const ProgressScreen = lazy(() => import("@/components/exercise/ProgressScreen"));
const ProfileScreen = lazy(() => import("@/components/exercise/ProfileScreen"));
const SettingsScreen = lazy(() => import("@/components/settings/SettingsScreen"));
const ProgressScreens = lazy(() => import("@/components/containers/ProgressScreens"));
const ReportsScreens = lazy(() => import("@/components/containers/ReportsScreens"));

function SettingsGeneralRoute() {
  return <SettingsScreen active="general" />;
}

function SettingsTokensRoute() {
  return <SettingsScreen active="tokens" />;
}

function SettingsSessionsRoute() {
  return <SettingsScreen active="sessions" />;
}

/** Every dashboard route mapped to its lazily loaded screen component. */
export const DASHBOARD_ROUTES: Record<string, ComponentType> = {
  "/dashboard/": DashboardHome,
  "/dashboard/finance": FinanceScreens,
  "/dashboard/finance/compare": CompareScreen,
  "/dashboard/productivity": ProductivityScreens,
  "/dashboard/habitos": HabitsDashboard,
  "/dashboard/ejercicio": ExerciseScreen,
  "/dashboard/ejercicio/semana": WeekScreen,
  "/dashboard/ejercicio/historial": HistoryScreen,
  "/dashboard/ejercicio/biblioteca": LibraryScreen,
  "/dashboard/ejercicio/progreso": ProgressScreen,
  "/dashboard/ejercicio/perfil": ProfileScreen,
  "/dashboard/ajustes": SettingsGeneralRoute,
  "/dashboard/ajustes/tokens": SettingsTokensRoute,
  "/dashboard/ajustes/sesiones": SettingsSessionsRoute,
  "/dashboard/progreso": ProgressScreens,
  "/dashboard/reportes": ReportsScreens,
};

/** Discreet structure skeleton shown while a section's chunk loads. */
function WorkspaceSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t("common.loading")}
      className="animate-pulse space-y-5"
    >
      <div className="space-y-2">
        <div className="h-7 w-48 max-w-full rounded bg-hair" />
        <div className="h-4 w-72 max-w-full rounded bg-hair/70" />
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {[0, 1, 2].map((card) => (
          <div key={card} className="rounded-xl border border-hair bg-card p-5">
            <div className="h-3 w-20 rounded bg-hair" />
            <div className="mt-4 h-7 w-28 rounded bg-hair/80" />
          </div>
        ))}
      </div>
      <div className="rounded-xl border border-hair bg-card p-5">
        <div className="h-4 w-32 rounded bg-hair" />
        <div className="mt-4 h-24 rounded bg-hair/60" />
      </div>
    </div>
  );
}

/**
 * Persistent keep-alive host for dashboard sections. Each first visit mounts
 * its route pane lazily; visited panes stay mounted but hidden so local state,
 * timers and in-progress forms survive section switches.
 */
export default function DashboardWorkspace() {
  const rawPathname = useDashboardPathname();
  const pathname = normalizePathname(rawPathname);
  const [visited, setVisited] = useState<string[]>(() => [pathname]);
  if (!visited.includes(pathname)) {
    // Adjust derived state during render so a newly visited pane is recorded
    // before commit without an effect-triggered cascading render.
    setVisited([...visited, pathname]);
  }
  const previousPathnameRef = useRef(pathname);

  // If keyboard focus was inside the pane that just became hidden, move it to
  // the main landmark instead of leaving it on an inaccessible subtree.
  useEffect(() => {
    const previous = previousPathnameRef.current;
    if (previous === pathname) return;
    previousPathnameRef.current = pathname;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    const previousPane = Array.from(
      document.querySelectorAll<HTMLElement>("[data-dashboard-route]"),
    ).find((pane) => pane.dataset.dashboardRoute === previous);
    if (!previousPane || !previousPane.contains(active)) return;
    const main = document.getElementById("main-content");
    if (!main) return;
    if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
    main.focus({ preventScroll: true });
  }, [pathname]);

  // The active route is rendered immediately, even before the visited effect
  // commits, so a new section never lags a render behind the URL change.
  const routesToRender = visited.includes(pathname) ? visited : [...visited, pathname];

  return (
    <>
      {routesToRender.map((route) => {
        const active = route === pathname;
        const Screen = DASHBOARD_ROUTES[route];
        return (
          <div
            key={route}
            data-dashboard-route={route}
            hidden={!active}
            aria-hidden={active ? undefined : "true"}
            className={active ? "contents" : undefined}
          >
            {Screen ? (
              <Suspense fallback={<WorkspaceSkeleton />}>
                <Screen />
              </Suspense>
            ) : null}
          </div>
        );
      })}
    </>
  );
}
