import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SWRConfig } from "swr";
import type { EventWire } from "@/lib/api/productivity";
import { t } from "@/lib/i18n";
import { addDaysYmd, bogotaDayStart } from "@/lib/time/bogota";
import ProductivityScreens from "./ProductivityScreens";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";
const API = "http://test.local/api";
/** The single read the screen must issue: the unbounded owned list. */
const EVENTS_URL = `${API}/events?shape=brief`;

/**
 * RFC 3339 instant at a Bogotá wall-clock hour on a fixed calendar day.
 * The screen's "today" is the America/Bogota calendar day (`toISODate` and
 * `eventOverlapsDate`), so fixtures and the frozen clock must share that day
 * rather than the host TZ — otherwise CI's UTC clock shifts the fixtures.
 */
const TODAY_YMD = "2026-10-12";
const FIXED_NOW = new Date("2026-10-12T15:00:00Z"); // 10:00 in Bogotá

function bogotaInstant(ymd: string, hour: number): string {
  const dayStart = bogotaDayStart(ymd);
  if (dayStart === null) throw new Error(`invalid day ${ymd}`);
  return new Date(dayStart + hour * 60 * 60 * 1000).toISOString();
}

function fixedDay(offset: number): string {
  return addDaysYmd(TODAY_YMD, offset);
}

function event(
  id: string,
  title: string,
  starts_at: string,
  ends_at: string | null = null,
): EventWire {
  return { id, title, kind: "event", starts_at, ends_at, all_day: false, location: null };
}

/** Two of the four events touch the local day; the other two do not, so a KPI
 * fed from a narrower read can never coincidentally match `TODAY_COUNT`. The
 * spanning one (started yesterday, ends today) is the boundary that pins "the
 * same bounds the derivation already used". */
const TODAY_COUNT = 2;

function eventsFixture(): EventWire[] {
  return [
    event("e1", "Cobro de ayer", bogotaInstant(fixedDay(-1), 10)),
    event("e2", "Trasnoche", bogotaInstant(fixedDay(-1), 22), bogotaInstant(TODAY_YMD, 2)),
    event("e3", "Reunión de hoy", bogotaInstant(TODAY_YMD, 23)),
    event("e4", "Viaje de la próxima semana", bogotaInstant(fixedDay(7), 10)),
  ];
}

let events: EventWire[] = [];
/** While set, `/events` stays unanswered so the loading state can be pinned. */
let eventsPending = false;
/** Every URL the screen actually requested, in order. */
let requested: string[] = [];
let tasksFixture: Array<Record<string, unknown>> = [];
let notesFixture: Array<Record<string, unknown>> = [];
let patchTaskFailure = false;
let patchNoteFailure = false;
const seenPatches: string[] = [];

function json(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as Response;
}

/** Backend-shaped `from`/`to` predicate: a reopened bounded read answers with a
 * different payload instead of silently reusing the full list. */
function ranged(from: string | null, to: string | null): EventWire[] {
  if (!from && !to) return events;
  const start = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
  const end = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
  return events.filter((item) => {
    const itemStart = Date.parse(item.starts_at);
    const itemEnd = item.ends_at ? Date.parse(item.ends_at) : itemStart;
    return itemStart <= end && itemEnd >= start;
  });
}

/** S3c: the client now sends root-relative `/api/...` URLs and MSW may hand the
 * stub a `Request`; resolve every shape against the jsdom document origin so
 * the recorded URL is always absolute and comparable. */
function toUrl(input: RequestInfo | URL): URL {
  if (typeof input === "string") return new URL(input, window.location.origin);
  if (input instanceof URL) return input;
  return new URL(input.url, window.location.origin);
}

const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
  const url = toUrl(input);
  const method = (init?.method ?? "GET").toUpperCase();
  requested.push(url.toString());
  if (url.pathname === "/api/events") {
    if (eventsPending) return new Promise<Response>(() => {});
    return Promise.resolve(json(ranged(url.searchParams.get("from"), url.searchParams.get("to"))));
  }
  if (url.pathname === "/api/tasks") return Promise.resolve(json(tasksFixture));
  if (url.pathname.startsWith("/api/tasks/") && method === "PATCH") {
    seenPatches.push(url.pathname);
    if (patchTaskFailure) {
      return Promise.resolve(json({ code: "INTERNAL_ERROR", message: "boom" }, 500));
    }
    return Promise.resolve(json({ ...tasksFixture[0], status: "completed" }));
  }
  if (url.pathname === "/api/notes/search") return Promise.resolve(json(notesFixture));
  if (url.pathname.startsWith("/api/notes/") && method === "PATCH") {
    seenPatches.push(url.pathname);
    if (patchNoteFailure) {
      return Promise.resolve(json({ code: "INTERNAL_ERROR", message: "boom" }, 500));
    }
    return Promise.resolve(json({ ...notesFixture[0], is_pinned: true }));
  }
  // Goals and the other untouched reads stay empty: only the pinned fixtures
  // above feed the error-path tests.
  return Promise.resolve(json([]));
});
vi.stubGlobal("fetch", fetchMock);

function eventsRequests(): string[] {
  return requested.filter((url) => toUrl(url).pathname === "/api/events");
}

function renderScreens() {
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <ProductivityScreens />
    </SWRConfig>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  events = eventsFixture();
  eventsPending = false;
  requested = [];
  tasksFixture = [];
  notesFixture = [];
  patchTaskFailure = false;
  patchNoteFailure = false;
  seenPatches.length = 0;
  fetchMock.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("S18 · la pantalla de productividad lee /events una sola vez", () => {
  it("hace una única request sin rango y el KPI de hoy sale de la lista derivada", async () => {
    renderScreens();
    // The KPI label only mounts once every read settled, so the request budget
    // is already final when this resolves.
    const kpiLabel = await screen.findByText(t("productivity.kpiTodayEvents"));
    expect(eventsRequests()).toEqual([EVENTS_URL]);

    const tile = kpiLabel.closest("article");
    expect(tile).not.toBeNull();
    expect(within(tile as HTMLElement).getByText(String(TODAY_COUNT))).toBeInTheDocument();
    expect(
      within(tile as HTMLElement).getByText(t("productivity.kpiTodayEventsUnitMany", { n: TODAY_COUNT })),
    ).toBeInTheDocument();

    // The Eventos card derives its «Hoy» pill from the same `allEvents` list, so
    // both figures must agree (one derivation, no second "today" definition).
    const eventTabs = screen.getByRole("group", { name: t("productivity.events") });
    expect(
      within(eventTabs).getByRole("button", { name: `${t("productivity.viewToday")} (${TODAY_COUNT})` }),
    ).toBeInTheDocument();
    expect(
      within(eventTabs).getByRole("button", { name: `${t("productivity.viewAllEvents")} (4)` }),
    ).toBeInTheDocument();
  });

  it("mientras /events carga deja el KPI en su skeleton sin abrir un segundo rango", async () => {
    eventsPending = true;
    renderScreens();
    expect(
      await screen.findByRole("status", { name: t("productivity.kpiLoading") }),
    ).toBeInTheDocument();
    // Same loading behaviour as before: the tile row is the skeleton, not a
    // zero-valued KPI, and the pending read is still the only events request.
    expect(screen.queryByText(t("productivity.kpiTodayEvents"))).not.toBeInTheDocument();
    expect(eventsRequests()).toEqual([EVENTS_URL]);
  });
});

describe("E4 task toggle and note pin error handling", () => {
  it("surfaces a task toggle failure as the save error", async () => {
    tasksFixture = [
      {
        id: "t1",
        title: "Buy shoes",
        description: null,
        priority: "high",
        status: "pending",
        due_date: null,
        completed_at: null,
        goal_id: null,
        sort_order: 0,
      },
    ];
    patchTaskFailure = true;
    renderScreens();

    const section = await screen.findByRole("region", { name: t("productivity.tasks") });
    const checkbox = await within(section).findByRole("checkbox", {
      name: "Completar Buy shoes",
    });
    fireEvent.click(checkbox);

    expect(await screen.findByText(t("productivity.saveFailed"))).toBeInTheDocument();
    expect(screen.queryByText(t("productivity.deleteFailed"))).not.toBeInTheDocument();
    expect(seenPatches).toEqual(["/api/tasks/t1"]);
  });

  it("surfaces a note pin failure with the save message, not the delete message", async () => {
    notesFixture = [
      {
        id: "n1",
        title: "Plan",
        body: "x",
        is_markdown: true,
        is_pinned: false,
        updated_at: "2026-09-09T10:00:00Z",
      },
    ];
    patchNoteFailure = true;
    renderScreens();

    const section = await screen.findByRole("region", { name: t("productivity.notes") });
    fireEvent.click(await within(section).findByRole("button", { name: "Fijar Plan" }));

    expect(await screen.findByText(t("productivity.saveFailed"))).toBeInTheDocument();
    expect(screen.queryByText(t("productivity.deleteFailed"))).not.toBeInTheDocument();
    expect(seenPatches).toEqual(["/api/notes/n1"]);
  });
});
