import { createElement as h } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The route's only dependency: a controllable `GET /me` answer. The gate
 * probes with `probeSession`, derived from the same spy (`true` = payload,
 * `false` = no identity). */
const checkSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({
  checkSession,
  probeSession: () => checkSession().then((ok: boolean) => (ok ? { id: "probe-user" } : null)),
}));

/** The shell itself is a large data surface with its own tests; this file only
 * pins that the route waits for the session probe before mounting it (S3f). */
vi.mock("@/components/containers/DashboardHome", () => ({
  DashboardHomeShell: () => h("div", { "data-testid": "dashboard-shell" }, "Panel"),
}));

import DashboardPage from "./page";

function deferred(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("dashboard route session gate (S3f)", () => {
  beforeEach(() => {
    checkSession.mockReset();
  });

  it("renders the neutral placeholder, not the shell, until the session probe answers", async () => {
    const probe = deferred();
    checkSession.mockReturnValue(probe.promise);

    render(h(DashboardPage, null));

    expect(screen.getByRole("main")).toHaveTextContent("Cargando…");
    expect(screen.queryByTestId("dashboard-shell")).not.toBeInTheDocument();
    expect(document.querySelector("#app-sidebar")).toBeNull();

    await act(async () => {
      probe.resolve(true);
      await probe.promise;
    });

    expect(screen.getByTestId("dashboard-shell")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
