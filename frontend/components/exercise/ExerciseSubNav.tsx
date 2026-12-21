"use client";

import Link from "next/link";
import { useDashboardPathname } from "@/components/layout/DashboardNavigation";
import { t, type EsKey } from "@/lib/i18n";

interface SubNavItem {
  href: string;
  labelKey: EsKey;
}

const SUB_NAV_ITEMS: SubNavItem[] = [
  { href: "/dashboard/ejercicio/", labelKey: "exercise.subnav.hoy" },
  { href: "/dashboard/ejercicio/semana/", labelKey: "exercise.subnav.semana" },
  { href: "/dashboard/ejercicio/historial/", labelKey: "exercise.subnav.historial" },
  { href: "/dashboard/ejercicio/biblioteca/", labelKey: "exercise.subnav.biblioteca" },
  { href: "/dashboard/ejercicio/progreso/", labelKey: "exercise.subnav.progreso" },
  { href: "/dashboard/ejercicio/perfil/", labelKey: "exercise.subnav.perfil" },
];

function cleanPath(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  return withoutQuery.length > 1 && withoutQuery.endsWith("/")
    ? withoutQuery.slice(0, -1)
    : withoutQuery;
}

/** Exact route match: `/dashboard/ejercicio/` (Hoy) must not light up while
 * the user is on Semana/Perfil/Biblioteca. */
export function isExerciseSubNavActive(pathname: string | null, href: string): boolean {
  return cleanPath(pathname ?? "") === cleanPath(href);
}

/**
 * Module sub-navigation shared by every Exercise screen. Wraps (no horizontal
 * page overflow at 390px) and keeps 44px targets; the active destination
 * carries `aria-current="page"`.
 */
export function ExerciseSubNav() {
  const pathname = useDashboardPathname();
  return (
    <nav
      aria-label={t("exercise.subnav.ariaLabel")}
      className="mb-4 flex flex-wrap gap-1 rounded-xl border border-hair bg-panel/60 p-1.5"
    >
      {SUB_NAV_ITEMS.map((item) => {
        const active = isExerciseSubNavActive(pathname, item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex min-h-11 items-center justify-center whitespace-nowrap rounded-lg border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
              active
                ? "border-signal/40 bg-signal/15 text-signal-soft shadow-[0_0_10px_rgba(56,189,248,0.25)]"
                : "border-transparent text-muted hover:border-hair hover:bg-card hover:text-instrument"
            }`}
          >
            {t(item.labelKey)}
          </Link>
        );
      })}
    </nav>
  );
}

export default ExerciseSubNav;
