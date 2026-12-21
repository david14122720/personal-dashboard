"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { useSWRConfig } from "swr";
import { t, type EsKey } from "@/lib/i18n";

const DASHBOARD_ROOT = "/dashboard/";
const HISTORY_STATE_KEY = "__dashboardNavEntry";
const HISTORY_PATH_PREFIX = "path:";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Normalize a dashboard pathname to its canonical route key. Every route keeps
 * its slashless form except the dashboard root, which is `/dashboard/`.
 */
export function normalizePathname(pathname: string): string {
  if (!pathname) return DASHBOARD_ROOT;
  const withoutTrailing = pathname.replace(/\/+$/, "");
  if (withoutTrailing === "/dashboard") return DASHBOARD_ROOT;
  return withoutTrailing || "/";
}

/** Existing labels for each dashboard route's document title. */
export const DASHBOARD_TITLE_KEYS: Record<string, EsKey> = {
  "/dashboard/finance": "nav.finance",
  "/dashboard/finance/compare": "compare.tabTitle",
  "/dashboard/productivity": "nav.productivity",
  "/dashboard/habitos": "nav.habits",
  "/dashboard/ejercicio": "nav.exercise",
  "/dashboard/ejercicio/semana": "exercise.subnav.semana",
  "/dashboard/ejercicio/historial": "exercise.subnav.historial",
  "/dashboard/ejercicio/biblioteca": "exercise.subnav.biblioteca",
  "/dashboard/ejercicio/progreso": "exercise.subnav.progreso",
  "/dashboard/ejercicio/perfil": "exercise.subnav.perfil",
  "/dashboard/ajustes": "nav.general",
  "/dashboard/ajustes/tokens": "tokens.title",
  "/dashboard/ajustes/sesiones": "settings.tabSessions",
  "/dashboard/progreso": "progress.title",
  "/dashboard/reportes": "reports.title",
};

/** Browser tab title for a normalized dashboard route. */
export function dashboardTitleForPathname(pathname: string): string {
  const route = normalizePathname(pathname);
  const rootTitle = t("dashboard.panelTitle");
  if (route === DASHBOARD_ROOT) return rootTitle;
  const labelKey = DASHBOARD_TITLE_KEYS[route];
  return labelKey ? `${t(labelKey)} · ${rootTitle}` : rootTitle;
}

export type DashboardSWRKeyFilter = (key: unknown) => boolean;

const isStringKey = (key: unknown): key is string => typeof key === "string";

const homeEvents = (key: string): boolean =>
  key === "productivity/events" || key.startsWith("productivity/events?");

const progressReportFilter: DashboardSWRKeyFilter = (key) =>
  isStringKey(key) &&
  (key === "dashboard/net-worth" ||
    key === "productivity/habits-today" ||
    key.startsWith("habits-history") ||
    key === "productivity/goals" ||
    key === "dashboard/tasks?view=done" ||
    homeEvents(key));

/**
 * SWR cache-key predicates for background revalidation on revisit. Each
 * predicate matches only the reads owned by that route's mounted pane; shell
 * keys (`dashboard/me`) are deliberately absent so section switches never
 * refetch the session identity.
 */
export const DASHBOARD_REVALIDATION_FILTERS: Record<string, DashboardSWRKeyFilter> = {
  "/dashboard/": (key) =>
    isStringKey(key) &&
    (key === "dashboard/accounts" ||
      key === "dashboard/tasks" ||
      key === "finance/movements" ||
      key.startsWith("finance/movements-summary") ||
      key === "finance/categories-history" ||
      key === "productivity/habits-today" ||
      key === "productivity/goals" ||
      homeEvents(key)),
  "/dashboard/finance": (key) =>
    isStringKey(key) &&
    (key === "dashboard/accounts" ||
      key === "finance/categories" ||
      key === "finance/categories-history" ||
      key === "finance/assets" ||
      key === "finance/movements" ||
      key.startsWith("finance/movements:") ||
      key.startsWith("finance/movements-summary")),
  "/dashboard/finance/compare": (key) =>
    isStringKey(key) &&
    (key === "dashboard/accounts" ||
      key === "finance/categories-history" ||
      key === "finance/categories" ||
      key === "finance/movements" ||
      key.startsWith("finance/movements:")),
  "/dashboard/productivity": (key) =>
    isStringKey(key) &&
    (key === "productivity/goals" ||
      key === "productivity/tasks" ||
      homeEvents(key) ||
      key.startsWith("productivity/notes-search")),
  "/dashboard/habitos": (key) =>
    isStringKey(key) &&
    (key === "productivity/habits-list" || key.startsWith("habits-history")),
  "/dashboard/ejercicio": (key) =>
    isStringKey(key) &&
    (key.startsWith("exercise/context") || key.startsWith("exercise/catalog/")),
  "/dashboard/ejercicio/semana": (key) =>
    isStringKey(key) &&
    (key.startsWith("exercise/workouts") ||
      key === "exercise/templates" ||
      key.startsWith("exercise/catalog")),
  "/dashboard/ejercicio/historial": (key) =>
    isStringKey(key) &&
    (key.startsWith("exercise/sessions") ||
      key.startsWith("exercise/workouts") ||
      key.startsWith("exercise/history/by-exercise/") ||
      key.startsWith("exercise/history/by-muscle/")),
  "/dashboard/ejercicio/biblioteca": (key) =>
    isStringKey(key) && key.startsWith("exercise/catalog"),
  "/dashboard/ejercicio/progreso": (key) =>
    isStringKey(key) &&
    (key.startsWith("exercise/stats?") ||
      key.startsWith("exercise/body") ||
      key.startsWith("exercise/sessions") ||
      key.startsWith("exercise/history/by-exercise/") ||
      key.startsWith("exercise/measurements")),
  "/dashboard/ejercicio/perfil": (key) =>
    isStringKey(key) &&
    (key === "exercise/profile" ||
      key.startsWith("exercise/body") ||
      key.startsWith("exercise/measurements")),
  "/dashboard/ajustes": (key) =>
    isStringKey(key) &&
    (key === "dashboard/accounts" ||
      key === "finance/categories-finance" ||
      key === "finance/categories" ||
      key === "finance/categories-history"),
  // Tokens and sessions panels use direct fetches, not SWR, so there are no
  // cache keys to revalidate for those routes.
  "/dashboard/ajustes/tokens": () => false,
  "/dashboard/ajustes/sesiones": () => false,
  "/dashboard/progreso": progressReportFilter,
  "/dashboard/reportes": progressReportFilter,
};

export function getDashboardRevalidationFilter(
  pathname: string,
): DashboardSWRKeyFilter | null {
  return DASHBOARD_REVALIDATION_FILTERS[normalizePathname(pathname)] ?? null;
}

export interface DashboardNavigationContextValue {
  pathname: string;
  navigate: (href: string, options?: { replace?: boolean }) => void;
}

const DashboardNavigationContext =
  createContext<DashboardNavigationContextValue | null>(null);

function isDashboardPathname(pathname: string): boolean {
  return pathname === "/dashboard" || pathname.startsWith("/dashboard/");
}

function readHistoryStateKey(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const value = (state as Record<string, unknown>)[HISTORY_STATE_KEY];
  return typeof value === "string" && value ? value : null;
}

function historyStateWithEntry(key: string): Record<string, unknown> {
  const current = typeof window !== "undefined" ? window.history.state : null;
  const base =
    current && typeof current === "object" && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {};
  return { ...base, [HISTORY_STATE_KEY]: key };
}

function currentScrollY(): number {
  if (typeof window === "undefined") return 0;
  return window.scrollY || window.pageYOffset || 0;
}

/**
 * Dashboard SPA navigation provider.
 *
 * Starts from Next's pathname (normalized), then owns instant client
 * navigation: capture-phase anchor interception pushes the URL through
 * `history.pushState` and updates the exposed pathname in the same event, so
 * active nav items and the keep-alive workspace switch without waiting for a
 * Next route payload. Back/forward use popstate plus per-history scroll
 * restoration; entering a section by click always starts at the top.
 */
export function DashboardNavigation({ children }: { children: ReactNode }) {
  const nextPathname = usePathname();
  const initialPathname = normalizePathname(nextPathname ?? DASHBOARD_ROOT);
  const { mutate } = useSWRConfig();

  const [pathname, setPathname] = useState(initialPathname);
  const [scrollTick, setScrollTick] = useState(0);
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  const currentEntryKeyRef = useRef(`${HISTORY_PATH_PREFIX}${initialPathname}`);
  const scrollByEntryRef = useRef(new Map<string, number>());
  const entryCounterRef = useRef(0);
  const pendingScrollRef = useRef<number | null>(null);
  const visitedRoutesRef = useRef(new Set<string>([initialPathname]));
  const lastNextPathRef = useRef(initialPathname);
  const lastRevalidatedPathRef = useRef(initialPathname);

  // Adopt an existing entry key after hydration (never during render).
  useEffect(() => {
    const key = readHistoryStateKey(window.history.state);
    if (key) currentEntryKeyRef.current = key;
  }, []);

  // Manual scroll restoration: the provider saves/restores per history entry.
  useEffect(() => {
    const previous = window.history.scrollRestoration;
    try {
      window.history.scrollRestoration = "manual";
    } catch {
      // Older environments may not implement the property; scroll policy still
      // runs through the provider's own effects.
    }
    return () => {
      try {
        window.history.scrollRestoration = previous;
      } catch {
        // Ignore restoration failure during teardown.
      }
    };
  }, []);

  const navigateToUrl = useCallback((url: URL, replace = false) => {
    const targetPathname = normalizePathname(url.pathname);
    scrollByEntryRef.current.set(currentEntryKeyRef.current, currentScrollY());

    entryCounterRef.current += 1;
    const entryKey = `dashboard-nav-${entryCounterRef.current}`;
    const state = historyStateWithEntry(entryKey);
    const relativeUrl = `${url.pathname}${url.search}${url.hash}`;
    try {
      if (replace) {
        window.history.replaceState(state, "", relativeUrl);
      } else {
        window.history.pushState(state, "", relativeUrl);
      }
    } catch {
      window.location.assign(url.href);
      return;
    }

    currentEntryKeyRef.current = entryKey;
    scrollByEntryRef.current.set(entryKey, 0);
    pathnameRef.current = targetPathname;
    setPathname(targetPathname);
    pendingScrollRef.current = 0;
    setScrollTick((tick) => tick + 1);
  }, []);

  const navigate = useCallback(
    (href: string, options?: { replace?: boolean }) => {
      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin || !isDashboardPathname(url.pathname)) {
        window.location.assign(url.href);
        return;
      }
      navigateToUrl(url, options?.replace === true);
    },
    [navigateToUrl],
  );

  const handleDocumentClick = useCallback(
    (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      const anchor = element?.closest<HTMLAnchorElement>("a[href]") ?? null;
      if (!anchor) return;
      if (anchor.hasAttribute("data-no-spa") || anchor.hasAttribute("download")) return;
      const targetAttr = anchor.getAttribute("target");
      if (targetAttr && targetAttr !== "_self") return;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref) return;
      const href = rawHref.trim();
      if (!href || href.startsWith("#")) return;
      if (/^(mailto|tel|javascript):/i.test(href)) return;

      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      if (url.origin !== window.location.origin) return;
      if (!isDashboardPathname(url.pathname)) return;

      event.preventDefault();
      event.stopPropagation();
      navigateToUrl(url, false);
    },
    [navigateToUrl],
  );

  const handlePopState = useCallback((event: PopStateEvent) => {
    scrollByEntryRef.current.set(currentEntryKeyRef.current, currentScrollY());
    const nextPathname = normalizePathname(window.location.pathname || DASHBOARD_ROOT);
    const stateKey = readHistoryStateKey(event.state);
    const nextEntryKey = stateKey ?? `${HISTORY_PATH_PREFIX}${nextPathname}`;
    currentEntryKeyRef.current = nextEntryKey;
    pathnameRef.current = nextPathname;
    pendingScrollRef.current = scrollByEntryRef.current.get(nextEntryKey) ?? 0;
    setPathname(nextPathname);
    setScrollTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    document.addEventListener("click", handleDocumentClick, true);
    window.addEventListener("popstate", handlePopState);
    return () => {
      document.removeEventListener("click", handleDocumentClick, true);
      window.removeEventListener("popstate", handlePopState);
    };
  }, [handleDocumentClick, handlePopState]);

  // Sync when Next's own pathname changes unexpectedly (e.g. a router push or
  // popstate-driven Next update). Echoes equal to our current state are no-ops.
  useEffect(() => {
    const normalizedNext = normalizePathname(nextPathname ?? DASHBOARD_ROOT);
    if (normalizedNext === lastNextPathRef.current) return;
    lastNextPathRef.current = normalizedNext;
    if (normalizedNext === pathnameRef.current) return;

    scrollByEntryRef.current.set(currentEntryKeyRef.current, currentScrollY());
    currentEntryKeyRef.current = `${HISTORY_PATH_PREFIX}${normalizedNext}`;
    pathnameRef.current = normalizedNext;
    setPathname(normalizedNext);
    pendingScrollRef.current = 0;
    setScrollTick((tick) => tick + 1);
  }, [nextPathname]);

  // Background revalidation: only a route that was already visited revalidates
  // its own cached keys; the first visit waits for the pane's own mounts.
  useEffect(() => {
    if (pathname === lastRevalidatedPathRef.current) return;
    lastRevalidatedPathRef.current = pathname;
    if (!visitedRoutesRef.current.has(pathname)) {
      visitedRoutesRef.current.add(pathname);
      return;
    }
    const filter = getDashboardRevalidationFilter(pathname);
    if (filter) void mutate(filter);
  }, [pathname, mutate]);

  // Apply the pending scroll after the destination pane is visible.
  useEffect(() => {
    const target = pendingScrollRef.current;
    if (target === null) return;
    pendingScrollRef.current = null;
    window.scrollTo(0, target);
  }, [pathname, scrollTick]);

  // Per-route tab titles; restore whatever title existed before mount.
  useIsomorphicLayoutEffect(() => {
    const previousTitle = document.title;
    return () => {
      document.title = previousTitle;
    };
  }, []);
  useIsomorphicLayoutEffect(() => {
    document.title = dashboardTitleForPathname(pathname);
  }, [pathname]);

  const contextValue = useMemo(
    () => ({ pathname, navigate }),
    [pathname, navigate],
  );

  return (
    <DashboardNavigationContext.Provider value={contextValue}>
      {children}
    </DashboardNavigationContext.Provider>
  );
}

/** Normalized dashboard pathname from the provider; falls back to Next outside it. */
export function useDashboardPathname(): string {
  const context = useContext(DashboardNavigationContext);
  const nextPathname = usePathname();
  if (context) return context.pathname;
  return nextPathname ?? DASHBOARD_ROOT;
}

function fallbackNavigate(href: string): void {
  if (typeof window !== "undefined") window.location.assign(href);
}

/** Programmatic dashboard navigation; falls back to a document navigation outside the provider. */
export function useDashboardNavigate(): DashboardNavigationContextValue["navigate"] {
  const context = useContext(DashboardNavigationContext);
  return context?.navigate ?? fallbackNavigate;
}

export default DashboardNavigation;
