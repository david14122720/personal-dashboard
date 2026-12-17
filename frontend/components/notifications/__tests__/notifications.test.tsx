import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MUTED_KEY, useNotifications } from "../useNotifications";
import NotificationBell from "../NotificationBell";
import NotificationList from "../NotificationList";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

vi.mock("next/dynamic", () => ({ default: () => () => null }));
const q = (data: unknown) => ({ data, error: undefined, isLoading: false });
// S-F: the debt/savings hooks are deleted — the mock spreads the surviving
// module instead of excluding removed hooks. Any regression reintroducing a
// /debts or /savings-goals read fails the type check.
let tasks: unknown[] | null = null;
let events: unknown[] | null = null;
let eventsVisibleArg: boolean | undefined;
let layout: { widgets: Array<{ id: string; type: string; order: number; size: string }> } | null = null;
vi.mock("@/lib/api/dashboard", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api/dashboard")>();
  return { ...mod, useTasks: () => q(tasks ?? []), useEvents: (_from?: string | null, _to?: string | null, v?: boolean) => { eventsVisibleArg = v; return q(events ?? []); },
    usePreferences: () => q({ preferences: { currency_code: "COP", locale: "es-CO", dashboard_layout: layout } }) };
});
const day = (off: number) => {
  const d = new Date(); d.setDate(d.getDate() + off);
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-${`${d.getDate()}`.padStart(2, "0")}`;
};
function Probe() {
  const n = useNotifications();
  return (<div><output data-testid="p8-count">{`${n.count}|${n.overdue.length}|${n.upcoming.length}`}</output>
    <button type="button" onClick={() => n.toggleMute("e-3")}>mute-e-3</button></div>);
}
beforeEach(() => { tasks = []; events = []; eventsVisibleArg = undefined; layout = null; localStorage.clear(); });

describe("useNotifications S-H (sin deudas)", () => {
  it("badge = vencidas (tasks + eventos pasados) + 7d visibles, sin deudas", async () => {
    tasks = [{ id: "t-old", title: "Tarea", status: "pending", due_date: day(-2) }];
    events = [
      { id: "e-old", title: "Cobro vencido", kind: "payment_due", starts_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString() },
      { id: "e-3", title: "Cobro próximo", kind: "payment_due", starts_at: day(3) },
    ];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("3|2|1");
  });
  it("próximos cobros = misma unión y orden que upcoming-payments (solo eventos payment_due)", async () => {
    const { toUpcomingPayments } = await import("@/lib/dashboard/transforms");
    events = [
      { id: "e-3", title: "Cobro 3", kind: "payment_due", starts_at: day(3) },
      { id: "e-1", title: "Cobro 1", kind: "payment_due", starts_at: day(1) },
    ];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("2|0|2");
    const union = toUpcomingPayments(events as never, new Date());
    expect(union.map((i) => i.id)).toEqual(["e-1", "e-3"]);
  });
  it("ventana 7d inclusiva, 8d fuera y sin-fecha excluida", async () => {
    events = [
      { id: "e-7", title: "E7", kind: "payment_due", starts_at: day(7) },
      { id: "e-8", title: "E8", kind: "payment_due", starts_at: day(8) },
      { id: "e-x", title: "SinFecha", kind: "payment_due", starts_at: null },
    ];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("1|0|1");
  });
  it("un layout sin el widget retirado conserva los próximos cobros de evento (W2 RED)", async () => {
    layout = {
      widgets: [
        { id: "upcoming-payments", type: "list", order: 20, size: "lg" },
        { id: "pending-tasks", type: "list", order: 22, size: "md" },
        { id: "upcoming-events", type: "list", order: 23, size: "md" },
        { id: "goal-progress", type: "chart", order: 30, size: "md" },
      ],
    };
    events = [{ id: "e-3", title: "Cobro", kind: "payment_due", starts_at: day(3) }];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("1|0|1");
    expect(eventsVisibleArg).toBe(true);
  });
  it("mute por item resta del badge, sigue listado y persiste reload", async () => {
    events = [{ id: "e-3", title: "Cobro", kind: "payment_due", starts_at: day(3) }];
    const { unmount } = render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("1|0|1");
    fireEvent.click(screen.getByRole("button", { name: "mute-e-3" }));
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("0|0|1");
    expect(JSON.parse(localStorage.getItem(MUTED_KEY) ?? "{}")).toEqual({ "e-3": true });
    unmount(); render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("0|0|1");
  });
  it("un mute de deuda archivado queda inerte: sin error y sin efecto en el badge", async () => {
    events = [{ id: "e-3", title: "Cobro", kind: "payment_due", starts_at: day(3) }];
    localStorage.setItem(MUTED_KEY, JSON.stringify({ "debt:abc": true }));
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("1|0|1");
  });
  it("mute por categoria via layout excluye del badge", async () => {
    const { DEFAULT_DASHBOARD_LAYOUT } = await import("@/lib/api/dashboard");
    layout = { widgets: DEFAULT_DASHBOARD_LAYOUT.widgets.filter((w) => w.id !== "upcoming-payments") };
    events = [{ id: "e-3", title: "Cobro", kind: "payment_due", starts_at: day(3) }];
    tasks = [{ id: "t-old", title: "Tarea", status: "pending", due_date: day(-1) }];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("1|1|0");
  });
  it("ocultar upcoming-events también excluye los próximos cobros", async () => {
    const { DEFAULT_DASHBOARD_LAYOUT } = await import("@/lib/api/dashboard");
    layout = { widgets: DEFAULT_DASHBOARD_LAYOUT.widgets.filter((w) => w.id !== "upcoming-events") };
    events = [{ id: "e-3", title: "Cobro", kind: "payment_due", starts_at: day(3) }];
    render(<Probe />);
    expect(await screen.findByTestId("p8-count")).toHaveTextContent("0|0|0");
  });
});

describe("NotificationBell S-H", () => {
  it("badge accesible con panel teclado y Esc", async () => {
    tasks = [{ id: "t-old", title: "Tarea", price: 10, status: "pending", due_date: day(-1) }];
    render(<NotificationBell />);
    const btn = await screen.findByRole("button", { name: /1 avisos pendientes/ });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("dialog", { name: "Avisos" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(btn).toHaveAttribute("aria-expanded", "false");
  });
});

describe("NotificationList S-H", () => {
  it("vacios exactos, orden, switch y ver-en-seccion", async () => {
    const { rerender } = render(<NotificationList overdue={[]} upcoming={[]} muted={{}} onToggleMute={() => {}} />);
    expect(screen.getByText("Sin vencidas 🎉")).toBeInTheDocument();
    expect(screen.getByText("Nada por vencer en 7 días")).toBeInTheDocument();
    const onToggle = vi.fn();
    rerender(<NotificationList overdue={[{ id: "b", kind: "event", title: "B", due: day(-1), source: "event" }, { id: "a", kind: "task", title: "A", due: day(-5), source: "task" }]} upcoming={[{ id: "e-1", kind: "event", title: "Cobro", due: day(2), source: "event" }]} muted={{}} onToggleMute={onToggle} />);
    const rows = screen.getAllByRole("switch");
    expect(rows).toHaveLength(3);
    expect(screen.getByText("A").compareDocumentPosition(screen.getByText("B")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: /B/ }));
    expect(onToggle).toHaveBeenCalledWith("b");
    expect(screen.queryByText("Ver en Finanzas")).not.toBeInTheDocument();
    expect(screen.getAllByText("Ver en Productividad")).toHaveLength(3);
    await act(async () => {});
  });
});
