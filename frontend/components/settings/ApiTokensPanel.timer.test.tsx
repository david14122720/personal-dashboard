import { createElement as h } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The panel's data layer, stubbed so the 60s deadline is the only clock in the
 * test: no MSW round-trips, no real timers, no wall-clock dependence. */
const api = vi.hoisted(() => ({
  listTokens: vi.fn(),
  createToken: vi.fn(),
  revokeToken: vi.fn(),
  revokeAllTokens: vi.fn(),
}));
vi.mock("@/lib/api/tokens", () => api);

const checkSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ checkSession }));

import ApiTokensPanel, { TOKEN_AUTO_CLEAR_MS } from "@/components/settings/ApiTokensPanel";

const RAW_TOKEN = "pd_rawSecretOnlyOnce";

/** Let every pending promise in the panel settle while state is still
 * observable; with fake timers installed this is the only way to advance the
 * async flow (no network, no real delays). */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderCreatedPanel(): Promise<{ unmount: () => void }> {
  const view = render(h(ApiTokensPanel, null));
  await flush();

  fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
    target: { value: "deploy" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Crear token" }));
  await flush();

  expect(screen.getByText(RAW_TOKEN)).toBeInTheDocument();
  return view;
}

describe("ApiTokensPanel raw secret lifetime (S3e)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    checkSession.mockResolvedValue(true);
    api.listTokens.mockResolvedValue([]);
    api.createToken.mockResolvedValue({
      id: "33333333-3333-3333-3333-333333333333",
      name: "deploy",
      token: RAW_TOKEN,
      prefix: "pd_rawSec",
      expires_at: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("drops the raw token from state and DOM 60 seconds after it appears", async () => {
    await renderCreatedPanel();
    expect(screen.getByText("Token creado")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(TOKEN_AUTO_CLEAR_MS - 1);
    });
    expect(screen.getByText(RAW_TOKEN)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });

    // The secret is gone from the DOM and the one-shot card is dismissed; the
    // created token keeps living in the list through its name and prefix only.
    expect(screen.queryByText(RAW_TOKEN)).not.toBeInTheDocument();
    expect(screen.queryByText("Token creado")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Tokens de API/ })).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the pending auto-clear when the panel unmounts", async () => {
    const view = await renderCreatedPanel();
    expect(vi.getTimerCount()).toBe(1);

    view.unmount();

    // No deadline survives the unmount, and the secret is out of the document.
    expect(vi.getTimerCount()).toBe(0);
    expect(document.body.textContent).not.toContain(RAW_TOKEN);
  });

  it("restarts the deadline for a second token instead of keeping two", async () => {
    await renderCreatedPanel();
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(TOKEN_AUTO_CLEAR_MS / 2);
    });
    fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
      target: { value: "second" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Crear token" }));
    await flush();

    // The newest secret owns the only live deadline: the first one is cleared,
    // so the visible token survives the remainder of the original deadline.
    expect(vi.getTimerCount()).toBe(1);
    expect(screen.getByText(RAW_TOKEN)).toBeInTheDocument();
  });
});
