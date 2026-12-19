import { createElement as h } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const probeSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ probeSession }));

vi.mock("@/components/layout/AppShell", () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    h("div", { "data-testid": "exercise-shell" }, children),
}));

vi.mock("@/components/exercise/ExerciseScreen", () => ({
  default: () => h("div", { "data-testid": "exercise-screen" }, "Ejercicio"),
}));

import ExercisePage from "./page";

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

    render(h(ExercisePage, null));

    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("exercise-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("exercise-screen")).not.toBeInTheDocument();

    await act(async () => {
      probe.resolve({ id: "u1", email: "owner@example.test", preferences: {} });
      await probe.promise;
    });

    expect(screen.getByTestId("exercise-shell")).toBeInTheDocument();
    expect(screen.getByTestId("exercise-screen")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("does not mount the exercise screen when the probe never answers", () => {
    probeSession.mockReturnValue(new Promise(() => {}));
    render(h(ExercisePage, null));
    expect(screen.queryByTestId("exercise-screen")).not.toBeInTheDocument();
    expect(screen.queryByTestId("exercise-shell")).not.toBeInTheDocument();
  });
});
