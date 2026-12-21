import { createElement as h, type ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/",
}));

/** The route's only dependency: a controllable `GET /me` answer. The gate
 * probes with `probeSession`, derived from the same spy (`true` = payload,
 * `false` = no identity). */
const probeSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ probeSession }));

vi.mock("@/components/layout/AppShell", () => ({
  default: ({ children }: { children: ReactNode }) =>
    h("div", { "data-testid": "app-shell" }, children),
}));

/** The home screen is a large data surface with its own tests; this file pins
 * that the persistent layout waits for the session probe before mounting it. */
vi.mock("@/components/containers/DashboardHome", () => ({
  default: () => h("div", { "data-testid": "dashboard-shell" }, "Panel"),
}));

import DashboardLayout from "./layout";

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("dashboard route session gate (S3f)", () => {
  beforeEach(() => {
    probeSession.mockReset();
  });

  it("renders the neutral placeholder, not the shell, until the session probe answers", async () => {
    const probe = deferred();
    probeSession.mockReturnValue(probe.promise);

    render(h(DashboardLayout));

    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("app-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-shell")).not.toBeInTheDocument();
    expect(document.querySelector("#app-sidebar")).toBeNull();

    await act(async () => {
      probe.resolve({ id: "probe-user" });
      await probe.promise;
    });

    const shell = await screen.findByTestId("app-shell");
    expect(await screen.findByTestId("dashboard-shell")).toBeInTheDocument();
    expect(shell).toContainElement(screen.getByTestId("dashboard-shell"));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
