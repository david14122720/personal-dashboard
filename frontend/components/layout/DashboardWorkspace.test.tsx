import { createElement as h, useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  path: "/dashboard/",
  homeMounts: 0,
  releaseProfile: null as null | (() => void),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => testState.path,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    h("a", { href, ...rest }, children),
}));

vi.mock("@/components/containers/DashboardHome", () => ({
  default: function MockDashboardHome() {
    const [draft, setDraft] = useState("");
    const [ticks, setTicks] = useState(0);
    const [mountId] = useState(() => {
      testState.homeMounts += 1;
      return testState.homeMounts;
    });
    useEffect(() => {
      const interval = window.setInterval(() => setTicks((value) => value + 1), 20);
      return () => window.clearInterval(interval);
    }, []);
    return h(
      "div",
      { "data-testid": "screen-home", "data-mount-id": mountId },
      h("input", {
        "aria-label": "borrador",
        value: draft,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
      }),
      h("span", { "data-testid": "home-ticks" }, ticks),
    );
  },
}));

vi.mock("@/components/containers/FinanceScreens", () => ({
  default: () => h("div", { "data-testid": "screen-finance" }, "Finanzas"),
}));

vi.mock("@/components/finance/CompareScreen", () => ({
  default: () => h("div", { "data-testid": "screen-compare" }, "Comparar"),
}));

vi.mock("@/components/containers/ProductivityScreens", () => ({
  default: () => h("div", { "data-testid": "screen-productivity" }, "Productividad"),
}));

vi.mock("@/components/habits/HabitsDashboard", () => ({
  default: () => h("div", { "data-testid": "screen-habits" }, "Hábitos"),
}));

vi.mock("@/components/exercise/ExerciseScreen", () => ({
  default: () => h("div", { "data-testid": "screen-exercise" }, "Ejercicio"),
}));

vi.mock("@/components/exercise/WeekScreen", () => ({
  default: () => h("div", { "data-testid": "screen-week" }, "Semana"),
}));

vi.mock("@/components/exercise/HistoryScreen", () => ({
  default: () => h("div", { "data-testid": "screen-history" }, "Historial"),
}));

vi.mock("@/components/exercise/LibraryScreen", () => ({
  default: () => h("div", { "data-testid": "screen-library" }, "Biblioteca"),
}));

vi.mock("@/components/exercise/ProgressScreen", () => ({
  default: () => h("div", { "data-testid": "screen-progress-exercise" }, "Progreso ejercicio"),
}));

vi.mock("@/components/exercise/ProfileScreen", async () => {
  await new Promise<void>((resolve) => {
    testState.releaseProfile = resolve;
  });
  return { default: () => h("div", { "data-testid": "screen-profile" }, "Perfil") };
});

vi.mock("@/components/settings/SettingsScreen", () => ({
  default: ({ active }: { active: string }) =>
    h("div", { "data-testid": "screen-settings" }, active),
}));

vi.mock("@/components/containers/ProgressScreens", () => ({
  default: () => h("div", { "data-testid": "screen-progress" }, "Progreso"),
}));

vi.mock("@/components/containers/ReportsScreens", () => ({
  default: () => h("div", { "data-testid": "screen-reports" }, "Reportes"),
}));

import DashboardWorkspace, {
  DASHBOARD_ROUTES,
  normalizePathname,
} from "./DashboardWorkspace";
import DashboardNavigation from "./DashboardNavigation";

afterEach(() => {
  cleanup();
  testState.path = "/dashboard/";
});

function paneFor(routeKey: string): HTMLElement {
  const pane = document.querySelector<HTMLElement>(
    `[data-dashboard-route="${routeKey}"]`,
  );
  if (!pane) throw new Error(`No pane for ${routeKey}`);
  return pane;
}

describe("DashboardWorkspace route normalization", () => {
  it("strips trailing slashes except the dashboard root", () => {
    expect(normalizePathname("/dashboard/")).toBe("/dashboard/");
    expect(normalizePathname("/dashboard")).toBe("/dashboard/");
    expect(normalizePathname("/dashboard/finance/")).toBe("/dashboard/finance");
    expect(normalizePathname("/dashboard/finance")).toBe("/dashboard/finance");
    expect(normalizePathname("/dashboard/ejercicio/semana/")).toBe("/dashboard/ejercicio/semana");
  });
});

describe("DashboardWorkspace lazy loading", () => {
  it("shows a discreet skeleton immediately on first visit, then the screen", async () => {
    testState.path = "/dashboard/ejercicio/perfil/";

    render(h(DashboardWorkspace));

    const pane = paneFor("/dashboard/ejercicio/perfil");
    expect(pane).not.toHaveAttribute("hidden");
    expect(pane).not.toHaveAttribute("aria-hidden");

    const skeleton = screen.getByRole("status");
    expect(skeleton).toHaveAttribute("aria-busy", "true");
    expect(skeleton).not.toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("screen-profile")).not.toBeInTheDocument();

    await waitFor(() => expect(testState.releaseProfile).not.toBeNull());
    await act(async () => {
      testState.releaseProfile?.();
      await Promise.resolve();
    });

    expect(await screen.findByTestId("screen-profile")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("DashboardWorkspace route map", () => {
  const routes: Array<[path: string, testId: string, content?: string]> = [
    ["/dashboard/", "screen-home"],
    ["/dashboard/finance/", "screen-finance"],
    ["/dashboard/finance/compare/", "screen-compare"],
    ["/dashboard/productivity/", "screen-productivity"],
    ["/dashboard/habitos/", "screen-habits"],
    ["/dashboard/ejercicio/", "screen-exercise"],
    ["/dashboard/ejercicio/semana/", "screen-week"],
    ["/dashboard/ejercicio/historial/", "screen-history"],
    ["/dashboard/ejercicio/biblioteca/", "screen-library"],
    ["/dashboard/ejercicio/progreso/", "screen-progress-exercise"],
    ["/dashboard/ejercicio/perfil/", "screen-profile"],
    ["/dashboard/ajustes/", "screen-settings", "general"],
    ["/dashboard/ajustes/tokens/", "screen-settings", "tokens"],
    ["/dashboard/ajustes/sesiones/", "screen-settings", "sessions"],
    ["/dashboard/progreso/", "screen-progress"],
    ["/dashboard/reportes/", "screen-reports"],
  ];

  it("maps every dashboard route to its screen", () => {
    expect(Object.keys(DASHBOARD_ROUTES).sort()).toEqual(
      routes.map(([path]) => normalizePathname(path)).sort(),
    );
  });

  it.each(routes)("renders %s without a trailing-slash mismatch", async (path, testId, content) => {
    testState.path = path;

    render(h(DashboardWorkspace));

    const pane = paneFor(normalizePathname(path));
    expect(pane).not.toHaveAttribute("hidden");
    expect(pane).not.toHaveAttribute("aria-hidden");

    const rendered = await screen.findByTestId(testId);
    expect(rendered).toBeInTheDocument();
    if (content) expect(rendered).toHaveTextContent(content);
  });
});

describe("DashboardWorkspace keep-alive", () => {
  it("keeps visited panes mounted and hidden while preserving DOM identity, input and timers", async () => {
    testState.path = "/dashboard/";
    const { rerender } = render(h(DashboardWorkspace));

    const input = (await screen.findByLabelText("borrador")) as HTMLInputElement;
    const homeNode = screen.getByTestId("screen-home");
    const homePane = paneFor("/dashboard/");
    expect(homePane).not.toHaveAttribute("hidden");
    expect(homePane).not.toHaveAttribute("aria-hidden");

    fireEvent.change(input, { target: { value: "borrador a medias" } });
    const initialTicks = Number(screen.getByTestId("home-ticks").textContent);
    await waitFor(() =>
      expect(Number(screen.getByTestId("home-ticks").textContent)).toBeGreaterThan(initialTicks),
    );

    testState.path = "/dashboard/finance/";
    rerender(h(DashboardWorkspace));

    const financePane = paneFor("/dashboard/finance");
    expect(financePane).not.toHaveAttribute("hidden");
    expect(homePane).toHaveAttribute("hidden");
    expect(homePane).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("screen-home")).toBe(homeNode);
    expect(screen.getByLabelText("borrador")).toHaveValue("borrador a medias");

    const financeScreen = await screen.findByTestId("screen-finance");
    expect(financeScreen).toBeInTheDocument();

    const hiddenTicks = Number(screen.getByTestId("home-ticks").textContent);
    await waitFor(() =>
      expect(Number(screen.getByTestId("home-ticks").textContent)).toBeGreaterThan(hiddenTicks),
    );

    testState.path = "/dashboard/";
    rerender(h(DashboardWorkspace));

    expect(homePane).not.toHaveAttribute("hidden");
    expect(homePane).not.toHaveAttribute("aria-hidden");
    expect(financePane).toHaveAttribute("hidden");
    expect(financePane).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("screen-home")).toBe(homeNode);
    expect(screen.getByLabelText("borrador")).toHaveValue("borrador a medias");
    expect(screen.getByTestId("screen-finance")).toBe(financeScreen);
  });

  it("keeps an unknown route inside a safe empty container without crashing", async () => {
    testState.path = "/dashboard/";
    const { rerender } = render(h(DashboardWorkspace));
    await screen.findByTestId("screen-home");

    testState.path = "/dashboard/ruta-desconocida/";
    rerender(h(DashboardWorkspace));

    expect(paneFor("/dashboard/")).toHaveAttribute("hidden");
    const unknownPane = paneFor("/dashboard/ruta-desconocida");
    expect(unknownPane).not.toHaveAttribute("hidden");
    expect(unknownPane).toBeEmptyDOMElement();
    expect(document.querySelector('[data-testid^="screen-"]')).not.toBeNull();
    expect(screen.queryByText("Sección no encontrada")).not.toBeInTheDocument();
  });
});

describe("DashboardWorkspace provider navigation", () => {
  it("switches panes synchronously via the provider and moves focus to main when the focused pane hides", async () => {
    testState.path = "/dashboard/";
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const { unmount } = render(
      h(
        DashboardNavigation,
        null,
        h(
          "main",
          { id: "main-content" },
          h("a", { href: "/dashboard/finance/" }, "Ir a finanzas"),
          h(DashboardWorkspace),
        ),
      ),
    );

    const input = await screen.findByLabelText("borrador");
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(document.title).toBe("Panel Personal");

    fireEvent.click(screen.getByRole("link", { name: "Ir a finanzas" }));

    const financePane = paneFor("/dashboard/finance");
    const homePane = paneFor("/dashboard/");
    expect(financePane).not.toHaveAttribute("hidden");
    expect(homePane).toHaveAttribute("hidden");
    expect(await screen.findByTestId("screen-finance")).toBeInTheDocument();
    expect(document.title).toBe("Finanzas · Panel Personal");
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    await waitFor(() => {
      const main = document.getElementById("main-content");
      expect(document.activeElement).toBe(main);
      expect(main).toHaveAttribute("tabindex", "-1");
    });

    unmount();
    scrollToSpy.mockRestore();
  });
});

