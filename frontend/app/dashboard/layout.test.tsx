import { createElement as h, type ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Controllable session probe used by the real SessionGate. */
const probeSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ probeSession }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/",
}));

vi.mock("@/components/layout/AppShell", () => ({
  default: ({ children }: { children: ReactNode }) =>
    h("div", { "data-testid": "dashboard-shell" }, children),
}));

vi.mock("@/components/layout/DashboardWorkspace", () => ({
  default: () => h("div", { "data-testid": "dashboard-workspace" }, "Sección activa"),
}));

import DashboardLayout from "./layout";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("dashboard layout", () => {
  beforeEach(() => {
    probeSession.mockReset();
  });

  it("shows the neutral Cargando placeholder and no shell before the probe resolves", async () => {
    const probe = deferred<unknown>();
    probeSession.mockReturnValue(probe.promise);

    render(h(DashboardLayout));

    expect(screen.getByRole("status")).toHaveTextContent("Cargando…");
    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("dashboard-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-workspace")).not.toBeInTheDocument();
    expect(document.querySelector("#app-sidebar")).toBeNull();

    await act(async () => {
      probe.resolve({ id: "u1" });
      await probe.promise;
    });
  });

  it("mounts exactly one shell wrapping one workspace after the probe resolves", async () => {
    probeSession.mockResolvedValue({ id: "u1" });

    render(h(DashboardLayout));

    // Still no shell on the synchronous pre-probe render.
    expect(screen.queryByTestId("dashboard-shell")).not.toBeInTheDocument();

    const shell = await screen.findByTestId("dashboard-shell");
    const workspace = await screen.findByTestId("dashboard-workspace");

    expect(screen.getAllByTestId("dashboard-shell")).toHaveLength(1);
    expect(screen.getAllByTestId("dashboard-workspace")).toHaveLength(1);
    expect(shell).toContainElement(workspace);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(probeSession).toHaveBeenCalledTimes(1);
  });

  it("never mounts the shell while the session probe stays unanswered", () => {
    probeSession.mockReturnValue(new Promise(() => {}));

    render(h(DashboardLayout));

    expect(screen.getByRole("status")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("dashboard-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-workspace")).not.toBeInTheDocument();
  });
});
