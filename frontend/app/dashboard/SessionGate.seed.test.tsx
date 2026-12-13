import { createElement as h } from "react";
import { act, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * S6 (hardening round 5): a dashboard navigation must cost one `GET /api/me`.
 *
 * The gate probed the session and the shell's preferences store fetched the
 * same endpoint again under its own SWR key, so every gated route paid two
 * requests and two extra SQL statements. The gate now seeds the preferences
 * cache with the response it already has, and a failed probe (401, network,
 * timeout) seeds nothing so the shell still owns its own retry.
 *
 * These tests assert the observable contract: the preferences consumer renders
 * the identity, and its own fetch runs only when there was nothing to seed.
 */

const spy = vi.hoisted(() => ({
  probes: 0,
  preferenceFetches: 0,
  result: null as { id: string; email: string } | null,
}));

const me = { id: "u1", email: "owner@example.test" };

vi.mock("@/lib/api/client", () => ({
  probeSession: async () => {
    spy.probes += 1;
    return spy.result;
  },
  checkSession: async () => spy.result !== null,
  apiGet: async () => {
    spy.preferenceFetches += 1;
    return me;
  },
}));

vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }));

import SessionGate from "./SessionGate";
import { usePreferences } from "@/lib/api/dashboard";

function PreferencesProbe() {
  const { data } = usePreferences();
  return h("span", { "data-testid": "preferences" }, data ? data.email : "empty");
}

/** A fresh cache per test keeps the seed from leaking between them. */
function mount() {
  return render(
    h(
      SWRConfig,
      { value: { provider: () => new Map(), dedupingInterval: 60_000 } },
      h(SessionGate, null, h(PreferencesProbe)),
    ),
  );
}

describe("SessionGate session probe", () => {
  beforeEach(() => {
    spy.probes = 0;
    spy.preferenceFetches = 0;
    spy.result = me;
  });

  it("seeds the preferences cache so the shell does not fetch /me again", async () => {
    mount();

    expect(await screen.findByText("owner@example.test")).toBeTruthy();
    expect(spy.probes).toBe(1);
    expect(spy.preferenceFetches).toBe(0);

    // Durability, not just the first paint: with stale-while-revalidate left on
    // (SWR's default) a seeded mount still schedules the duplicate one frame
    // later, so the guarantee is measured again after that window.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(spy.preferenceFetches).toBe(0);
  });

  it("leaves the fetch to the shell when the probe brought no identity", async () => {
    spy.result = null;
    mount();

    expect(await screen.findByText("owner@example.test")).toBeTruthy();
    expect(spy.probes).toBe(1);
    expect(spy.preferenceFetches).toBe(1);
  });
});
