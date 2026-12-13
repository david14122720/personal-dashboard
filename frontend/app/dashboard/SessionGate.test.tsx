import { createElement as h, type ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The gate's only dependency; a controllable promise models a slow `GET /me`.
 * The gate probes with `probeSession`, so the factory derives it from the same
 * spy: a resolved `true` is a payload, `false` is no identity. */
const checkSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({
  checkSession,
  probeSession: () => checkSession().then((ok: boolean) => (ok ? { id: "probe-user" } : null)),
}));

/**
 * S9: every gated route mounts its own page module, so the ordering contract
 * ("no shell before the probe answers") has to be asserted per route rather
 * than on the gate alone. The shells and their data hooks are replaced by a
 * marker: the assertion is about *when* a route paints, not about the shell's
 * markup, and the marker keeps a page that forgets the gate observable.
 */
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    h("a", { href, ...rest }, children),
}));
vi.mock("@/components/layout/AppShell", () => ({
  default: ({ children }: { children: ReactNode }) =>
    h("div", { "data-testid": "route-shell" }, children),
}));
vi.mock("@/components/containers/FinanceScreens", () => ({
  FinanceScreensShell: () => h("div", { "data-testid": "route-shell" }, "Finanzas"),
}));
vi.mock("@/components/containers/ProductivityScreens", () => ({
  ProductivityScreensShell: () => h("div", { "data-testid": "route-shell" }, "Productividad"),
}));
vi.mock("@/components/containers/ProgressScreens", () => ({
  ProgressScreensShell: () => h("div", { "data-testid": "route-shell" }, "Progreso"),
}));
vi.mock("@/components/containers/ReportsScreens", () => ({
  ReportsScreensShell: () => h("div", { "data-testid": "route-shell" }, "Reportes"),
}));
vi.mock("@/components/habits/HabitsDashboard", () => ({
  default: () => h("div", { "data-testid": "habits-dashboard" }, "Hábitos"),
}));
vi.mock("@/components/finance/FinanceSections", () => ({
  SectionShell: ({ children }: { children: ReactNode }) => h("section", null, children),
}));
vi.mock("@/components/finance/CategoryTrendChart", () => ({
  default: () => h("div", { "data-testid": "trend-chart" }),
}));
vi.mock("@/components/finance/TrendPeriodSelector", () => ({
  default: () => h("div", { "data-testid": "trend-period" }),
}));
// `finance/compare` reads SWR hooks directly in its component body; a stub keeps
// the route renderable without a network and without the real client module
// (which this file replaces with the `checkSession` spy).
vi.mock("@/lib/api/dashboard", () => ({
  // The gate seeds this key; the stubs below are what the routes render.
  ME_KEY: "dashboard/me",
  useAccounts: () => ({ data: undefined }),
  usePreferences: () => ({ data: undefined }),
}));
vi.mock("@/lib/api/finance", () => ({
  useCategories: () => ({ data: undefined }),
  useMovementsRange: () => ({ data: undefined }),
}));

import SessionGate from "./SessionGate";
import FinancePage from "./finance/page";
import ComparePage from "./finance/compare/page";
import HabitosPage from "./habitos/page";
import ProductivityPage from "./productivity/page";
import ProgresoPage from "./progreso/page";
import ReportesPage from "./reportes/page";

function deferred(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderGate(): void {
  render(
    h(SessionGate, null, h("div", { "data-testid": "chrome" }, "Contenido del panel")),
  );
}

/** S9: the dashboard routes that used to paint their shell before `GET /me`
 * answered. Each one must now hold the neutral placeholder first. */
const gatedRoutes: { route: string; Page: React.ComponentType }[] = [
  { route: "/dashboard/finance/", Page: FinancePage },
  { route: "/dashboard/finance/compare/", Page: ComparePage },
  { route: "/dashboard/habitos/", Page: HabitosPage },
  { route: "/dashboard/productivity/", Page: ProductivityPage },
  { route: "/dashboard/progreso/", Page: ProgresoPage },
  { route: "/dashboard/reportes/", Page: ReportesPage },
];

describe("SessionGate (S3f)", () => {
  beforeEach(() => {
    checkSession.mockReset();
  });

  it("renders a neutral placeholder, and no page content, until the session probe answers", async () => {
    const probe = deferred();
    checkSession.mockReturnValue(probe.promise);

    renderGate();

    // Only the neutral placeholder: the dashboard chrome is not in the DOM yet,
    // so an unauthenticated visitor never sees the shell.
    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.getByRole("status")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("chrome")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();

    await act(async () => {
      probe.resolve(true);
      await probe.promise;
    });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByTestId("chrome")).toBeInTheDocument();
    expect(checkSession).toHaveBeenCalledTimes(1);
  });

  it("renders the page once the probe answers without a session, because the redirect is central", async () => {
    checkSession.mockResolvedValue(false);

    renderGate();

    // `apiFetch` already navigated to /login/ on the 401; the gate must not
    // become a permanent blank page for a transient probe failure.
    expect(await screen.findByTestId("chrome")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(checkSession).toHaveBeenCalledTimes(1);
  });

  it("renders the page when the probe itself rejects, never a permanent blank (S9)", async () => {
    // `checkSession` is not supposed to reject (it bounds itself and resolves
    // false), but an unforeseen throw must still not park the placeholder
    // forever: the gate renders children on every settled outcome.
    checkSession.mockRejectedValue(new Error("probe crashed"));

    renderGate();

    expect(await screen.findByTestId("chrome")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("renders children after the bounded probe gives up on a hung /me (S9)", async () => {
    // The timeout lives in `checkSession`; this is its settled outcome. The
    // gate must treat it exactly like any other failed probe.
    checkSession.mockResolvedValue(false);

    renderGate();

    expect(await screen.findByTestId("chrome")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each(gatedRoutes)(
    "$route holds its shell until the session probe answers (S9)",
    async ({ Page }) => {
      const probe = deferred();
      checkSession.mockReturnValue(probe.promise);

      render(h(Page));

      // Held probe: the route must not paint its shell (sidebar, nav, data
      // widgets) for an anonymous visitor.
      expect(screen.getByRole("status")).toHaveTextContent("Cargando…");
      expect(screen.queryByTestId("route-shell")).not.toBeInTheDocument();

      await act(async () => {
        probe.resolve(true);
        await probe.promise;
      });

      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByTestId("route-shell")).toBeInTheDocument();
      // Exactly one probe: the route delegates to the gate and does not keep a
      // second `checkSession` of its own.
      expect(checkSession).toHaveBeenCalledTimes(1);
    },
  );
});
