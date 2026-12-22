import { describe, expect, it } from "vitest";
import {
  currentMonthKey,
  ledDotClass,
  monthsAgoStart,
  toFinanceScore,
  toGoalProgress,
  toISODate,
  toNotificationCount,
  toNotificationItems,
  toOverdueItems,
  toPendingTasks,
  toUpcomingEvents,
  toUpcomingPayments,
} from "./transforms";

// NOTE (S-F): toOutstandingDebt / toTotalSavings were deleted in S-H and
// toPendingDebts was deleted in S-F with its last consumer (PendingDebts
// widget). No removed-figure transform remains.

describe("dashboard transforms", () => {
  it("maps backend enums 1:1 to LED tokens", () => {
    expect(ledDotClass("ok")).toBe("bg-flow");
    expect(ledDotClass("warn")).toBe("bg-signal");
    expect(ledDotClass("over")).toBe("bg-alert");
    expect(ledDotClass("high")).toBe("bg-alert");
    expect(ledDotClass("bogus")).toBe("bg-instrument/30");
    expect(ledDotClass(null)).toBe("bg-instrument/30");
  });

  it("formats date helpers as Bogotá calendar strings", () => {
    const now = new Date("2026-09-07T15:00:00Z");
    expect(currentMonthKey(now)).toBe("2026-09");
    expect(monthsAgoStart(now, 11)).toBe("2025-10-01");
    expect(toISODate(now)).toBe("2026-09-07");
  });

  it("rolls the day/month in Bogotá, not in UTC", () => {
    const lateBogota = new Date("2026-10-01T02:30:00Z"); // 2026-09-30 21:30 Bogotá
    expect(toISODate(lateBogota)).toBe("2026-09-30");
    expect(currentMonthKey(lateBogota)).toBe("2026-09");
    expect(monthsAgoStart(lateBogota, 11)).toBe("2025-10-01");
  });
});

describe("toFinanceScore (S-H: net-worth-only)", () => {
  it("returns 100 when net worth is greater than zero", () => {
    expect(toFinanceScore({ netWorth: 80 })).toBe(100);
    expect(toFinanceScore({ netWorth: 0.01 })).toBe(100);
  });

  it("returns 0 when net worth is zero or negative, never a verdict", () => {
    expect(toFinanceScore({ netWorth: 0 })).toBe(0);
    expect(toFinanceScore({ netWorth: -200 })).toBe(0);
  });

  it("returns null when no net-worth data is available", () => {
    expect(toFinanceScore({ netWorth: null })).toBeNull();
    expect(toFinanceScore({ netWorth: undefined })).toBeNull();
  });
});

describe("upcoming payments 7d (events only)", () => {
  const now = new Date(2026, 8, 7, 12, 0, 0);
  const isoDay = (offset: number) => {
    const d = new Date(2026, 8, 7 + offset);
    const m = `${d.getMonth() + 1}`.padStart(2, "0");
    const day = `${d.getDate()}`.padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  };

  it("includes payment_due events ordered by due ascending", () => {
    const events = [
      { id: "e2", title: "Tarde", kind: "payment_due", starts_at: isoDay(3) },
      { id: "e1", title: "Temprano", kind: "payment_due", starts_at: new Date(2026, 8, 8, 10, 0, 0).toISOString() },
    ];
    const items = toUpcomingPayments(events, now);
    expect(items.map((i) => i.id)).toEqual(["e1", "e2"]);
    expect(items[0]).toMatchObject({ kind: "event", source: "event" });
  });

  it("includes today and hoy+7, excludes hoy+8", () => {
    const events = [
      { id: "today", title: "Hoy", kind: "payment_due", starts_at: isoDay(0) },
      { id: "plus7", title: "+7", kind: "payment_due", starts_at: isoDay(7) },
      { id: "plus8", title: "+8", kind: "payment_due", starts_at: isoDay(8) },
    ];
    const items = toUpcomingPayments(events, now);
    expect(items.map((i) => i.id).sort()).toEqual(["plus7", "today"]);
  });

  it("excludes dateless events", () => {
    const events = [{ id: "nodate", title: "Sin fecha", kind: "payment_due", starts_at: null }];
    expect(toUpcomingPayments(events, now)).toEqual([]);
  });

  it("keeps a same-day Bogotá payment in upcoming and out of overdue after UTC rollover", () => {
    const lateBogota = new Date("2026-10-01T02:30:00Z"); // 2026-09-30 21:30 Bogotá
    const event = {
      id: "same-bogota-day",
      title: "Hoy",
      kind: "payment_due",
      starts_at: "2026-09-30T23:00:00Z",
    };
    expect(toOverdueItems([], [event], lateBogota)).toEqual([]);
    expect(toUpcomingPayments([event], lateBogota).map((item) => item.id)).toEqual([
      "same-bogota-day",
    ]);
  });

  it("ignores non-payment_due events and invalid dates", () => {
    const good = new Date(2026, 8, 10, 15, 30, 0).toISOString();
    const items = toUpcomingPayments(
      [
        { id: "good", title: "OK", kind: "payment_due", starts_at: good },
        { id: "bad", title: "Bad", kind: "payment_due", starts_at: "not-a-date" },
        { id: "other-kind", title: "Otro", kind: "event", starts_at: good },
      ],
      now,
    );
    expect(items.map((i) => i.id)).toEqual(["good"]);
  });
});

describe("overdue items (S-H: tasks + past events, no debts)", () => {
  const now = new Date(2026, 8, 7, 12, 0, 0);
  const isoDay = (offset: number) => {
    const d = new Date(2026, 8, 7 + offset);
    const m = `${d.getMonth() + 1}`.padStart(2, "0");
    const day = `${d.getDate()}`.padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  };

  it("derives overdue tasks plus past payment_due events; event-today stays upcoming (JD-A-001)", () => {
    const tasks = [{ id: "t1", title: "Vencida", status: "pending", due_date: isoDay(-1) }];
    const events = [
      {
        id: "e0",
        title: "Ayer",
        kind: "payment_due",
        starts_at: new Date(2026, 8, 6, 23, 0, 0).toISOString(),
      },
      {
        id: "e1",
        title: "Cobro",
        kind: "payment_due",
        starts_at: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
      },
    ];
    const items = toOverdueItems(tasks, events, now);
    // JD-A-001: evento de hoy (hora pasada, dia vigente) va solo a Proximos.
    expect(items.map((i) => i.id).sort()).toEqual(["e0", "t1"]);
  });

  it("excludes future and completed", () => {
    const tasks = [
      { id: "future", title: "Futura", status: "pending", due_date: isoDay(2) },
      { id: "done", title: "Hecha", status: "completed", due_date: isoDay(-2) },
    ];
    expect(toOverdueItems(tasks, [], now)).toEqual([]);
  });
});

describe("payment_due hoy sin doble conteo (JD-A-001)", () => {
      const now = new Date(2026, 8, 7, 12, 0, 0); // hoy 12:00 local
      const atToday = (h: number, m = 0) => new Date(2026, 8, 7, h, m, 0).toISOString(); // hoy HH:MM local
      const event = (id: string, starts_at: string) => ({
        id,
        title: `E${id}`,
        kind: "payment_due" as const,
        starts_at,
      });

      it("evento hoy 09:00 (ya pasó la hora, no el día) no cae en Vencidas; badge total = 1", () => {
        const e = event("e1", atToday(9));
        const overdue = toOverdueItems([], [e], now);
        const upcoming = toUpcomingPayments([e], now);
        expect(overdue).toEqual([]);
        expect(upcoming.map((i) => i.id)).toEqual(["e1"]);
        const items = toNotificationItems(overdue, upcoming);
        expect(items).toHaveLength(1);
        expect(toNotificationCount(items, {}, null)).toBe(1);
      });

      it("evento de ayer 23:00 (día anterior) sigue en Vencidas", () => {
        const e = event("e2", new Date(2026, 8, 6, 23, 0, 0).toISOString());
        expect(toOverdueItems([], [e], now).map((i) => i.id)).toEqual(["e2"]);
        expect(toUpcomingPayments([e], now)).toEqual([]);
      });

      it("evento hoy 23:59 futuro queda solo en Próximos", () => {
        const e = event("e3", atToday(23, 59));
        expect(toOverdueItems([], [e], now)).toEqual([]);
        expect(toUpcomingPayments([e], now).map((i) => i.id)).toEqual(["e3"]);
      });
    });

describe("pending lists + goal progress + notifications (S-H)", () => {
  const now = new Date(2026, 8, 7, 12, 0, 0);
  const isoDay = (offset: number) => {
    const d = new Date(2026, 8, 7 + offset);
    const m = `${d.getMonth() + 1}`.padStart(2, "0");
    const day = `${d.getDate()}`.padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  };

  it("filters pending tasks and orders by due asc", () => {
    const tasks = [
      { id: "t2", title: "B", status: "pending", due_date: isoDay(3) },
      { id: "t1", title: "A", status: "in_progress", due_date: isoDay(1) },
      { id: "done", title: "Done", status: "completed", due_date: isoDay(0) },
    ];
    expect(toPendingTasks(tasks).map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("keeps 14d event visible in widget but out of 7d bell", () => {
    const events = [
      { id: "e10", title: "Lejano", kind: "event", starts_at: new Date(2026, 8, 17, 10, 0, 0).toISOString() },
    ];
    expect(toUpcomingEvents(events, now).map((e) => e.id)).toEqual(["e10"]);
    expect(toUpcomingPayments([{ id: "e10", title: "Lejano", kind: "event", starts_at: events[0].starts_at }], now)).toEqual([]);
  });

  it("computes the metas-only goal segment, no savings segment", () => {
    const progress = toGoalProgress([
      { id: "g1", name: "Correr", progress: 60, status: "active" },
    ]);
    expect(progress.goals[0]).toMatchObject({ id: "g1", pct: 60 });
    expect(progress).not.toHaveProperty("savings");
  });

  it("clamps goal pct", () => {
    const progress = toGoalProgress([{ id: "g", name: "G", progress: 250, status: "active" }]);
    expect(progress.goals[0].pct).toBe(100);
  });

  it("counts badge minus muted and hidden sources", () => {
    const overdue = [
      { id: "a", kind: "event" as const, title: "A", due: isoDay(-1), source: "event" },
      { id: "b", kind: "task" as const, title: "B", due: isoDay(-2), source: "task" },
    ];
    const upcoming = [
      { id: "c", kind: "event" as const, title: "C", due: isoDay(1), source: "event" },
      { id: "d", kind: "event" as const, title: "D", due: isoDay(2), source: "event" },
    ];
    const items = toNotificationItems(overdue, upcoming);
    expect(items).toHaveLength(4);
    expect(toNotificationCount(items, { c: true }, null)).toBe(3);
    expect(toNotificationCount(items, {}, new Set(["event"]))).toBe(3);
    expect(toNotificationCount(items, {}, new Set(["task"]))).toBe(1);
  });
});
