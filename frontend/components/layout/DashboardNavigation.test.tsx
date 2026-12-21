import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  path: "/dashboard/",
  mutate: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => testState.path,
}));

vi.mock("swr", () => ({
  useSWRConfig: () => ({ mutate: testState.mutate }),
}));

import DashboardNavigation, {
  DASHBOARD_REVALIDATION_FILTERS,
  dashboardTitleForPathname,
  getDashboardRevalidationFilter,
  normalizePathname,
  useDashboardNavigate,
  useDashboardPathname,
} from "./DashboardNavigation";

let scrollY = 0;
const scrollToMock = vi.fn();
const originalScrollTo = window.scrollTo;

function Probe() {
  const pathname = useDashboardPathname();
  const navigate = useDashboardNavigate();
  return (
    <div>
      <output data-testid="pathname">{pathname}</output>
      <nav aria-label="Prueba">
        <a
          href="/dashboard/"
          aria-current={pathname === "/dashboard/" ? "page" : undefined}
        >
          Dashboard
        </a>
        <a
          href="/dashboard/finance/"
          aria-current={pathname === "/dashboard/finance" ? "page" : undefined}
        >
          Finanzas
        </a>
        <a
          href="/dashboard/productivity/"
          aria-current={pathname === "/dashboard/productivity" ? "page" : undefined}
        >
          Productividad
        </a>
        <a href="/dashboard/finance/compare/?period=week#detalle">Comparar</a>
        <a href="http://test.local/dashboard/productivity/">Mismo origen</a>
        <a href="https://example.com/dashboard/finance/">Externo</a>
        <a href="mailto:foo@example.com">Correo</a>
        <a href="tel:+123">Teléfono</a>
        <a href="#seccion">Hash</a>
        <a href="/dashboard/finance/" data-no-spa>
          Sin SPA
        </a>
        <a href="/dashboard/finance/" download>
          Descarga
        </a>
        <a href="/dashboard/finance/" target="_blank">
          Nueva pestaña
        </a>
        <a href="/dashboard/finance/" target="_self">
          Misma pestaña
        </a>
        <a href="/login/">Login</a>
      </nav>
      <button
        type="button"
        onClick={() => navigate("/dashboard/ejercicio/?tab=hoy#inicio")}
      >
        Navegar
      </button>
      <input aria-label="campo" />
    </div>
  );
}

function renderNav() {
  return render(
    <DashboardNavigation>
      <Probe />
    </DashboardNavigation>,
  );
}

interface ClickResult {
  event: MouseEvent;
  reachedBubble: boolean;
}

function dispatchClick(
  element: Element,
  init: MouseEventInit = {},
): ClickResult {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...init,
  });
  let reachedBubble = false;
  const bubble = (clickEvent: Event) => {
    reachedBubble = true;
    // Avoid jsdom's unimplemented navigation for intentionally ignored links.
    if (!clickEvent.defaultPrevented) clickEvent.preventDefault();
  };
  element.addEventListener("click", bubble);
  act(() => {
    element.dispatchEvent(event);
  });
  element.removeEventListener("click", bubble);
  return { event, reachedBubble };
}

beforeEach(() => {
  testState.path = "/dashboard/";
  testState.mutate.mockReset();
  scrollY = 0;
  scrollToMock.mockReset();
  window.scrollTo = scrollToMock as unknown as typeof window.scrollTo;
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    get: () => scrollY,
  });
  Object.defineProperty(window, "pageYOffset", {
    configurable: true,
    get: () => scrollY,
  });
  window.history.replaceState(null, "", "/dashboard/");
  document.title = "Título inicial";
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.scrollTo = originalScrollTo;
  document.title = "";
  vi.restoreAllMocks();
});

describe("DashboardNavigation synchronous navigation", () => {
  it("updates pathname, URL, title and active nav in the same click without a Next route fetch", () => {
    const { container } = renderNav();
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/");
    expect(document.title).toBe("Panel Personal");

    const pageTitle = document.title;
    const financeLink = screen.getByRole("link", { name: "Finanzas" });
    const click = dispatchClick(financeLink);

    expect(click.event.defaultPrevented).toBe(true);
    expect(click.reachedBubble).toBe(false);
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
    expect(screen.getByRole("link", { name: "Finanzas" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(window.location.pathname).toBe("/dashboard/finance/");
    expect(document.title).toBe("Finanzas · Panel Personal");
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 0);
    // Same anchor elements stay in place (no shell remount).
    expect(screen.getByRole("link", { name: "Finanzas" })).toBe(financeLink);
    expect(container.querySelector("nav")).not.toBeNull();
    expect(pageTitle).not.toBe(document.title);

    const compare = screen.getByRole("link", { name: "Comparar" });
    const compareClick = dispatchClick(compare);
    expect(compareClick.event.defaultPrevented).toBe(true);
    expect(screen.getByTestId("pathname")).toHaveTextContent(
      "/dashboard/finance/compare",
    );
    expect(window.location.pathname).toBe("/dashboard/finance/compare/");
    expect(window.location.search).toBe("?period=week");
    expect(window.location.hash).toBe("#detalle");
    expect(document.title).toBe("Comparar · Panel Personal");
  });

  it("intercepts same-origin absolute links and target=_self", () => {
    renderNav();
    const absolute = screen.getByRole("link", { name: "Mismo origen" });
    const absoluteClick = dispatchClick(absolute);
    expect(absoluteClick.reachedBubble).toBe(false);
    expect(screen.getByTestId("pathname")).toHaveTextContent(
      "/dashboard/productivity",
    );

    const self = screen.getByRole("link", { name: "Misma pestaña" });
    const selfClick = dispatchClick(self);
    expect(selfClick.reachedBubble).toBe(false);
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
  });

  it.each([
    ["modificador meta", "Finanzas", { metaKey: true }],
    ["modificador ctrl", "Finanzas", { ctrlKey: true }],
    ["modificador shift", "Finanzas", { shiftKey: true }],
    ["modificador alt", "Finanzas", { altKey: true }],
    ["botón no izquierdo", "Finanzas", { button: 2 }],
    ["data-no-spa", "Sin SPA", {}],
    ["download", "Descarga", {}],
    ["target=_blank", "Nueva pestaña", {}],
    ["hash", "Hash", {}],
    ["externo", "Externo", {}],
    ["mailto", "Correo", {}],
    ["tel", "Teléfono", {}],
    ["login", "Login", {}],
  ] as Array<[string, string, MouseEventInit]>)(
    "ignores %s",
    (_label, linkName, init) => {
      const pushSpy = vi.spyOn(window.history, "pushState");
      renderNav();
      const link = screen.getByRole("link", { name: linkName });
      const click = dispatchClick(link, init);
      expect(click.reachedBubble).toBe(true);
      expect(pushSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/");
      expect(window.location.pathname).toBe("/dashboard/");
    },
  );

  it("handles keyboard-triggered clicks (detail 0, button 0)", () => {
    renderNav();
    const link = screen.getByRole("link", { name: "Finanzas" });
    link.focus();
    fireEvent.keyDown(link, { key: "Enter" });
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/");
    const click = dispatchClick(link, { detail: 0 });
    expect(click.event.defaultPrevented).toBe(true);
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
  });

  it("same-route click scrolls to top without remounting", () => {
    testState.path = "/dashboard/finance/";
    renderNav();
    const output = screen.getByTestId("pathname");
    const link = screen.getByRole("link", { name: "Finanzas" });
    scrollY = 320;
    dispatchClick(link);
    expect(screen.getByTestId("pathname")).toBe(output);
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 0);
  });

  it("navigates programmatically through useDashboardNavigate", () => {
    renderNav();
    fireEvent.click(screen.getByRole("button", { name: "Navegar" }));
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/ejercicio");
    expect(window.location.pathname).toBe("/dashboard/ejercicio/");
    expect(window.location.search).toBe("?tab=hoy");
    expect(window.location.hash).toBe("#inicio");
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 0);
  });
});

describe("DashboardNavigation popstate and scroll history", () => {
  it("saves scroll before leaving and restores it on back and forward", () => {
    renderNav();
    const pushSpy = vi.spyOn(window.history, "pushState");
    scrollY = 180;
    dispatchClick(screen.getByRole("link", { name: "Finanzas" }));
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 0);
    const financeState = pushSpy.mock.calls[0]?.[0];

    scrollY = 420;
    window.history.replaceState(null, "", "/dashboard/");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/");
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 180);
    expect(document.title).toBe("Panel Personal");

    scrollY = 75;
    window.history.replaceState(financeState, "", "/dashboard/finance/");
    act(() => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: financeState }),
      );
    });
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
    expect(scrollToMock).toHaveBeenLastCalledWith(0, 420);
    expect(document.title).toBe("Finanzas · Panel Personal");
  });

  it("sets scrollRestoration manual while mounted and restores it on unmount", () => {
    const original = window.history.scrollRestoration;
    const { unmount } = renderNav();
    expect(window.history.scrollRestoration).toBe("manual");
    unmount();
    expect(window.history.scrollRestoration).toBe(original);
  });

  it("syncs if Next's own pathname changes unexpectedly", () => {
    const { rerender } = renderNav();
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/");

    testState.path = "/dashboard/reportes/";
    rerender(
      <DashboardNavigation>
        <Probe />
      </DashboardNavigation>,
    );
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/reportes");
    expect(document.title).toBe("Reportes · Panel Personal");

    // A later unexpected Next change to another route syncs too.
    testState.path = "/dashboard/finance/";
    rerender(
      <DashboardNavigation>
        <Probe />
      </DashboardNavigation>,
    );
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance");
  });
});

describe("DashboardNavigation document titles", () => {
  it("maps every route to its Spanish tab title and restores on unmount", () => {
    expect(dashboardTitleForPathname("/dashboard/")).toBe("Panel Personal");
    expect(dashboardTitleForPathname("/dashboard/finance/")).toBe(
      "Finanzas · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/finance/compare/")).toBe(
      "Comparar · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/productivity/")).toBe(
      "Productividad · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/habitos/")).toBe(
      "Hábitos · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/")).toBe(
      "Ejercicio · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/semana/")).toBe(
      "Semana · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/historial/")).toBe(
      "Historial · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/biblioteca/")).toBe(
      "Biblioteca · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/progreso/")).toBe(
      "Progreso · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ejercicio/perfil/")).toBe(
      "Perfil · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ajustes/")).toBe(
      "Ajustes · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ajustes/tokens/")).toBe(
      "Tokens de API · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/ajustes/sesiones/")).toBe(
      "Sesiones · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/progreso/")).toBe(
      "Progreso · Panel Personal",
    );
    expect(dashboardTitleForPathname("/dashboard/reportes/")).toBe(
      "Reportes · Panel Personal",
    );

    document.title = "Original";
    const { unmount } = renderNav();
    expect(document.title).toBe("Panel Personal");
    unmount();
    expect(document.title).toBe("Original");
  });
});

describe("DashboardNavigation SWR revalidation on revisit", () => {
  it("does not revalidate the first visit, then revalidates only the active route on revisit", () => {
    renderNav();
    expect(testState.mutate).not.toHaveBeenCalled();

    dispatchClick(screen.getByRole("link", { name: "Finanzas" }));
    expect(testState.mutate).not.toHaveBeenCalled();

    dispatchClick(screen.getByRole("link", { name: "Productividad" }));
    expect(testState.mutate).not.toHaveBeenCalled();

    dispatchClick(screen.getByRole("link", { name: "Finanzas" }));
    expect(testState.mutate).toHaveBeenCalledTimes(1);
    const financeFilter = testState.mutate.mock.calls[0]?.[0] as (
      key: unknown,
    ) => boolean;
    expect(typeof financeFilter).toBe("function");
    expect(financeFilter("dashboard/accounts")).toBe(true);
    expect(financeFilter("finance/categories")).toBe(true);
    expect(financeFilter("finance/categories-history")).toBe(true);
    expect(financeFilter("finance/assets")).toBe(true);
    expect(financeFilter("finance/movements")).toBe(true);
    expect(financeFilter("finance/movements:2026-09-01:2026-09-30")).toBe(true);
    expect(financeFilter("finance/movements-summary:2026-09-01:2026-09-30:month")).toBe(
      true,
    );
    expect(financeFilter("dashboard/me")).toBe(false);
    expect(financeFilter("productivity/tasks")).toBe(false);
    expect(financeFilter("exercise/context?days_back=14&days_ahead=3")).toBe(false);

    dispatchClick(screen.getByRole("link", { name: "Dashboard" }));
    expect(testState.mutate).toHaveBeenCalledTimes(2);
    const homeFilter = testState.mutate.mock.calls[1]?.[0] as (
      key: unknown,
    ) => boolean;
    expect(homeFilter("dashboard/accounts")).toBe(true);
    expect(homeFilter("dashboard/tasks")).toBe(true);
    expect(homeFilter("finance/movements")).toBe(true);
    expect(homeFilter("finance/movements-summary:2026-09-01:2026-09-30:month")).toBe(
      true,
    );
    expect(homeFilter("finance/categories-history")).toBe(true);
    expect(homeFilter("productivity/habits-today")).toBe(true);
    expect(homeFilter("productivity/goals")).toBe(true);
    expect(homeFilter("productivity/events")).toBe(true);
    expect(homeFilter("productivity/events?from=a&to=b")).toBe(true);
    expect(homeFilter("dashboard/me")).toBe(false);
    expect(homeFilter("dashboard/tasks?view=overdue")).toBe(false);
    expect(homeFilter("exercise/context")).toBe(false);
  });

  it("publishes a filter for every dashboard route and keeps shell keys out", () => {
    const routes = [
      "/dashboard/",
      "/dashboard/finance",
      "/dashboard/finance/compare",
      "/dashboard/productivity",
      "/dashboard/habitos",
      "/dashboard/ejercicio",
      "/dashboard/ejercicio/semana",
      "/dashboard/ejercicio/historial",
      "/dashboard/ejercicio/biblioteca",
      "/dashboard/ejercicio/progreso",
      "/dashboard/ejercicio/perfil",
      "/dashboard/ajustes",
      "/dashboard/ajustes/tokens",
      "/dashboard/ajustes/sesiones",
      "/dashboard/progreso",
      "/dashboard/reportes",
    ];
    for (const route of routes) {
      expect(DASHBOARD_REVALIDATION_FILTERS[route]).toBeTypeOf("function");
      const filter = getDashboardRevalidationFilter(`${route}/`);
      expect(filter).toBeTypeOf("function");
      expect(filter?.("dashboard/me")).toBe(false);
    }
    expect(normalizePathname("/dashboard")).toBe("/dashboard/");
    expect(normalizePathname("/dashboard/finance/")).toBe("/dashboard/finance");

    const tokens = getDashboardRevalidationFilter("/dashboard/ajustes/tokens");
    expect(tokens?.("dashboard/accounts")).toBe(false);
    const sessions = getDashboardRevalidationFilter("/dashboard/ajustes/sesiones");
    expect(sessions?.("dashboard/accounts")).toBe(false);
    const general = getDashboardRevalidationFilter("/dashboard/ajustes/");
    expect(general?.("dashboard/accounts")).toBe(true);
    expect(general?.("finance/categories-finance")).toBe(true);
    expect(general?.("dashboard/me")).toBe(false);

    const week = getDashboardRevalidationFilter("/dashboard/ejercicio/semana/");
    expect(week?.("exercise/workouts?from=a&to=b")).toBe(true);
    expect(week?.("exercise/templates")).toBe(true);
    expect(week?.("exercise/stats?range=30d")).toBe(false);
    const history = getDashboardRevalidationFilter("/dashboard/ejercicio/historial/");
    expect(history?.("exercise/sessions")).toBe(true);
    expect(history?.("exercise/workouts?from=a&to=b")).toBe(true);
    expect(history?.("exercise/history/by-exercise/e1")).toBe(true);
    expect(history?.("exercise/history/by-muscle/m1")).toBe(true);
    const library = getDashboardRevalidationFilter("/dashboard/ejercicio/biblioteca/");
    expect(library?.("exercise/catalog?q=press&limit=100")).toBe(true);
    const profile = getDashboardRevalidationFilter("/dashboard/ejercicio/perfil/");
    expect(profile?.("exercise/profile")).toBe(true);
    expect(profile?.("exercise/body?range=90d")).toBe(true);
    const exerciseProgress = getDashboardRevalidationFilter(
      "/dashboard/ejercicio/progreso/",
    );
    expect(exerciseProgress?.("exercise/stats?range=30d")).toBe(true);
    expect(exerciseProgress?.("exercise/body?range=30d")).toBe(true);
    expect(exerciseProgress?.("exercise/sessions?from=a&to=b")).toBe(true);
    const comparison = getDashboardRevalidationFilter("/dashboard/finance/compare/");
    expect(comparison?.("finance/categories-history")).toBe(true);
    expect(comparison?.("finance/movements:2026-09-01:2026-09-30")).toBe(true);
    expect(comparison?.("finance/assets")).toBe(false);
    const habits = getDashboardRevalidationFilter("/dashboard/habitos/");
    expect(habits?.("productivity/habits-list")).toBe(true);
    expect(habits?.("habits-history:2026-09-01:2026-09-30")).toBe(true);
    const reports = getDashboardRevalidationFilter("/dashboard/reportes/");
    expect(reports?.("dashboard/net-worth")).toBe(true);
    expect(reports?.("productivity/habits-today")).toBe(true);
    expect(reports?.("habits-history:2026-09-01:2026-09-30")).toBe(true);
    expect(reports?.("productivity/goals")).toBe(true);
    expect(reports?.("dashboard/tasks?view=done")).toBe(true);
    expect(reports?.("productivity/events?from=a&to=b")).toBe(true);
  });
});

describe("DashboardNavigation hook fallback outside provider", () => {
  it("uses Next's usePathname outside the provider", () => {
    testState.path = "/dashboard/finance/";
    render(<Probe />);
    expect(screen.getByTestId("pathname")).toHaveTextContent("/dashboard/finance/");
  });
});
