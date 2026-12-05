/**
 * T8/S8 — one canonical SWR key per endpoint.
 *
 * `GET /subscriptions?shape=brief`, `GET /habits/today`, `GET /events?shape=brief`
 * and `GET /goals?shape=brief` were each fetched under two keys (a `dashboard/*`
 * one and a `finance/*`/`productivity/*` one). SWR dedupes requests by key, so a
 * view that mounted both consumers paid twice for identical data.
 *
 * These tests pin the observable contract:
 *  - with the dashboard widgets and the productivity reads mounted together
 *    (what the shell + page do in a real view), every endpoint answers exactly
 *    ONE network request;
 *  - every module that reads an endpoint exports the same canonical key for it,
 *    so future callers cannot reintroduce a second one.
 */
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { SWRConfig } from "swr";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import GoalProgress from "@/components/dashboard/widgets/GoalProgress";
import TodayHabits from "@/components/dashboard/widgets/TodayHabits";
import UpcomingEvents from "@/components/dashboard/widgets/UpcomingEvents";
import UpcomingPayments from "@/components/dashboard/widgets/UpcomingPayments";
import UpcomingSubs from "@/components/dashboard/widgets/UpcomingSubs";
import { EVENTS_KEY, SUBSCRIPTIONS_KEY, isEndpointKey } from "@/lib/api/keys";
import * as dashboardKeys from "@/lib/api/dashboard";
import * as productivityKeys from "@/lib/api/productivity";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

const FROM = "2026-09-01T00:00:00Z";
const TO = "2026-09-08T00:00:00Z";

/** One counter per endpoint: an extra entry is an extra network round-trip. */
const hits = { subscriptions: 0, habitsToday: 0, events: 0, goals: 0 };

const server = setupServer(
  http.get("http://test.local/api/subscriptions", () => {
    hits.subscriptions += 1;
    return HttpResponse.json([]);
  }),
  http.get("http://test.local/api/habits/today", () => {
    hits.habitsToday += 1;
    return HttpResponse.json([]);
  }),
  // «Hoy» also reads the Bogotá day's own logs (not one of the shared reads).
  http.get("http://test.local/api/habits/logs", () => HttpResponse.json([])),
  http.get("http://test.local/api/events", () => {
    hits.events += 1;
    return HttpResponse.json([]);
  }),
  http.get("http://test.local/api/goals", () => {
    hits.goals += 1;
    return HttpResponse.json([]);
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  hits.subscriptions = 0;
  hits.habitsToday = 0;
  hits.events = 0;
  hits.goals = 0;
});
afterAll(() => server.close());

/** The productivity side of the same four reads (habits, goals, events). */
function ProductivityProbes() {
  const habits = productivityKeys.useHabitsToday();
  const goals = productivityKeys.useGoals();
  const events = productivityKeys.useEvents(null, null);
  return (
    <output>{`${habits.data?.length ?? "pending"}:${goals.data?.length ?? "pending"}:${events.data?.length ?? "pending"}`}</output>
  );
}

describe("one canonical key per endpoint", () => {
  it("issues one request per endpoint when both widgets are mounted", async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <UpcomingPayments />
        <UpcomingSubs />
        <TodayHabits />
        <GoalProgress />
        <ProductivityProbes />
      </SWRConfig>,
    );

    // Every read has to actually reach the network before the count is pinned.
    await waitFor(() => {
      expect(hits.subscriptions).toBeGreaterThan(0);
      expect(hits.habitsToday).toBeGreaterThan(0);
      expect(hits.events).toBeGreaterThan(0);
      expect(hits.goals).toBeGreaterThan(0);
    });
    // The productivity side answered too (empty lists), so its mounts happened.
    await screen.findByText("0:0:0");

    expect(hits).toEqual({ subscriptions: 1, habitsToday: 1, events: 1, goals: 1 });
  });

  it("agrees on the subscriptions key", () => {
    expect(dashboardKeys.subscriptionsKey(true)).toBe("finance/subscriptions");
    expect(dashboardKeys.subscriptionsKey(false)).toBeNull();
  });

  it("agrees on the habits-today key", () => {
    expect(dashboardKeys.DASHBOARD_HABITS_TODAY_KEY).toBe(productivityKeys.HABITS_TODAY_KEY);
    expect(productivityKeys.HABITS_TODAY_KEY).toBe("productivity/habits-today");
  });

  it("agrees on the goals key", () => {
    expect(dashboardKeys.goalsKey(true)).toBe(productivityKeys.GOALS_KEY);
    expect(productivityKeys.GOALS_KEY).toBe("productivity/goals");
    expect(dashboardKeys.goalsKey(false)).toBeNull();
  });

  it("agrees on the events key, bounds included", () => {
    expect(productivityKeys.eventsKey(null, null)).toBe("productivity/events");
    expect(dashboardKeys.eventsKey(null, null, true)).toBe(productivityKeys.eventsKey(null, null));
    expect(dashboardKeys.eventsKey(FROM, TO, true)).toBe(productivityKeys.eventsKey(FROM, TO));
    expect(dashboardKeys.eventsKey(null, null, false)).toBeNull();
  });

  it("matches only the endpoint and its query variants", () => {
    expect(isEndpointKey(EVENTS_KEY, EVENTS_KEY)).toBe(true);
    expect(isEndpointKey(`${EVENTS_KEY}?from=${FROM}&to=${TO}`, EVENTS_KEY)).toBe(true);
    // A shared prefix is not the same endpoint, and the old dashboard key is gone.
    expect(isEndpointKey(`${EVENTS_KEY}-archive`, EVENTS_KEY)).toBe(false);
    expect(isEndpointKey("dashboard/events", EVENTS_KEY)).toBe(false);
    expect(isEndpointKey(null, SUBSCRIPTIONS_KEY)).toBe(false);
  });

  it("still retries the shared read the widget subscribes to", async () => {
    let calls = 0;
    server.use(
      http.get("http://test.local/api/events", () => {
        calls += 1;
        // First read fails; every retry answers, so the flow is deterministic.
        return calls === 1
          ? HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 })
          : HttpResponse.json([]);
      }),
    );

    render(
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <UpcomingEvents />
      </SWRConfig>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /reintentar/i }));
    // The retry predicate must still reach the canonical events key: one more
    // request, on the same key the productivity screen reads.
    await waitFor(() => expect(calls).toBe(2));
  });
});
