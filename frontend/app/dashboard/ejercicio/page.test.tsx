import { createElement as h, type ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/",
}));

const probeSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ probeSession }));

vi.mock("@/components/layout/AppShell", () => ({
  default: ({ children }: { children: ReactNode }) =>
    h("div", { "data-testid": "exercise-shell" }, children),
}));

vi.mock("@/components/exercise/ExerciseScreen", () => ({
  default: () => h("div", { "data-testid": "exercise-screen" }, "Ejercicio"),
}));

import DashboardLayout from "../layout";

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("exercise route session gate", () => {
  beforeEach(() => {
    probeSession.mockReset();
  });

  it("holds the shell and the exercise context read until the session probe answers", async () => {
    const probe = deferred();
    probeSession.mockReturnValue(probe.promise);

    render(h(DashboardLayout));

    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("exercise-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("exercise-screen")).not.toBeInTheDocument();

    await act(async () => {
      probe.resolve({ id: "u1", email: "owner@example.test", preferences: {} });
      await probe.promise;
    });

    expect(await screen.findByTestId("exercise-shell")).toBeInTheDocument();
    expect(await screen.findByTestId("exercise-screen")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("does not mount the exercise screen when the probe never answers", () => {
    probeSession.mockReturnValue(new Promise(() => {}));
    render(h(DashboardLayout));
    expect(screen.queryByTestId("exercise-screen")).not.toBeInTheDocument();
    expect(screen.queryByTestId("exercise-shell")).not.toBeInTheDocument();
  });
});
