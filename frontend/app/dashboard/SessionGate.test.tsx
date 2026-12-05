import { createElement as h } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The gate's only dependency; a controllable promise models a slow `GET /me`. */
const checkSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ checkSession }));

import SessionGate from "./SessionGate";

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
});
