import { createElement as h } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({ path: "/dashboard/ejercicio/" }));

vi.mock("next/navigation", () => ({
  usePathname: () => testState.path,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => h("a", { href, ...rest }, children),
}));

import DashboardNavigation from "@/components/layout/DashboardNavigation";
import { ExerciseSubNav, isExerciseSubNavActive } from "./ExerciseSubNav";

beforeEach(() => {
  testState.path = "/dashboard/ejercicio/";
  window.history.replaceState(null, "", "/dashboard/ejercicio/");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ExerciseSubNav", () => {
  it("falls back to Next's pathname outside the dashboard navigation provider", () => {
    testState.path = "/dashboard/ejercicio/semana/";
    render(h(ExerciseSubNav));
    const nav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(nav).getByRole("link", { name: "Semana" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Hoy" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(isExerciseSubNavActive("/dashboard/ejercicio/", "/dashboard/ejercicio/")).toBe(true);
    expect(isExerciseSubNavActive("/dashboard/ejercicio/semana/", "/dashboard/ejercicio/")).toBe(false);
  });

  it("updates its active item immediately from provider navigation", () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    render(
      h(
        DashboardNavigation,
        null,
        h(ExerciseSubNav),
      ),
    );
    const nav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    const semana = within(nav).getByRole("link", { name: "Semana" });
    expect(within(nav).getByRole("link", { name: "Hoy" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(semana);

    expect(within(nav).getByRole("link", { name: "Semana" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Hoy" })).not.toHaveAttribute(
      "aria-current",
    );
  });
});
