import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { SWRConfig } from "swr";
import BankAccountsSection from "./BankAccountsSection";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

interface AccountRow {
  id: string;
  name: string;
  currency: string;
  balance: string;
}

const ACCOUNT_SEED: AccountRow[] = [
  { id: "a1", name: "Principal", currency: "COP", balance: "100.00" },
  { id: "a2", name: "Nómina", currency: "COP", balance: "50.00" },
  { id: "a3", name: "Dólares", currency: "USD", balance: "10.00" },
];

let accounts: AccountRow[] = [];
let savingsIds: string[] = [];
let patches: Array<{ savings_account_ids?: string[] }> = [];
let deleteCalls: string[] = [];
let meGets = 0;
let patchMode: "ok" | "fail" = "ok";

const server = setupServer(
  http.get("http://test.local/api/me", () => {
    meGets += 1;
    return HttpResponse.json({
      id: "u1",
      email: "you@example.com",
      display_name: "You",
      preferences: {
        currency_code: "COP",
        locale: "es-CO",
        savings_account_ids: savingsIds,
      },
    });
  }),
  http.patch("http://test.local/api/me/preferences", async ({ request }) => {
    const body = (await request.json()) as { savings_account_ids?: string[] };
    patches.push(body);
    if (patchMode === "fail") {
      return HttpResponse.json({ code: "VALIDATION_ERROR", message: "bad" }, { status: 422 });
    }
    savingsIds = body.savings_account_ids ?? savingsIds;
    return HttpResponse.json({
      currency_code: "COP",
      locale: "es-CO",
      savings_account_ids: savingsIds,
    });
  }),
  http.get("http://test.local/api/accounts", () => HttpResponse.json(accounts)),
  http.delete("http://test.local/api/accounts/:id", ({ params }) => {
    const id = String(params.id);
    deleteCalls.push(id);
    accounts = accounts.filter((row) => row.id !== id);
    return new HttpResponse(null, { status: 204 });
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  accounts = ACCOUNT_SEED.map((row) => ({ ...row }));
  savingsIds = [];
  patches = [];
  deleteCalls = [];
  meGets = 0;
  patchMode = "ok";
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderSection() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <BankAccountsSection />
    </SWRConfig>,
  );
}

async function accountRow(name: string): Promise<HTMLElement> {
  const section = await screen.findByRole("region", { name: "Cuentas" });
  const label = await within(section).findByText(name);
  return label.closest("li") as HTMLElement;
}

describe("BankAccountsSection savings selection", () => {
  it("marks an account as savings with a red badge and patches exactly that id", async () => {
    renderSection();
    const row = await accountRow("Principal");
    expect(within(row).queryByText("Ahorros")).not.toBeInTheDocument();
    expect(row.className).not.toContain("border-alert/60");
    expect(
      within(row).getByRole("button", { name: "Marcar como ahorros: Principal" }),
    ).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(
      within(row).getByRole("button", { name: "Marcar como ahorros: Principal" }),
    );

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ savings_account_ids: ["a1"] });
    await waitFor(() => expect(within(row).getByText("Ahorros")).toBeInTheDocument());
    expect(
      within(row).getByRole("button", { name: "Quitar de ahorros: Principal" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(row.className).toContain("border-alert/60");
    expect(row.className).toContain("bg-alert/10");
    expect(within(row).getByText("Ahorros").className).toContain("text-alert-soft");
    await waitFor(() => expect(meGets).toBeGreaterThanOrEqual(2));
  });

  it("keeps both ids when a second account is marked as savings", async () => {
    savingsIds = ["a1"];
    renderSection();
    const principal = await accountRow("Principal");
    const nomina = await accountRow("Nómina");
    expect(
      within(principal).getByRole("button", { name: "Quitar de ahorros: Principal" }),
    ).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(
      within(nomina).getByRole("button", { name: "Marcar como ahorros: Nómina" }),
    );

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ savings_account_ids: ["a1", "a2"] });
    await waitFor(() =>
      expect(
        within(nomina).getByRole("button", { name: "Quitar de ahorros: Nómina" }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    expect(within(nomina).getByText("Ahorros")).toBeInTheDocument();
    expect(
      within(principal).getByRole("button", { name: "Quitar de ahorros: Principal" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("removes only the unmarked id and clears its red state", async () => {
    savingsIds = ["a1", "a2"];
    renderSection();
    const principal = await accountRow("Principal");
    const nomina = await accountRow("Nómina");

    fireEvent.click(
      within(principal).getByRole("button", { name: "Quitar de ahorros: Principal" }),
    );

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ savings_account_ids: ["a2"] });
    await waitFor(() =>
      expect(
        within(principal).getByRole("button", { name: "Marcar como ahorros: Principal" }),
      ).toHaveAttribute("aria-pressed", "false"),
    );
    expect(within(principal).queryByText("Ahorros")).not.toBeInTheDocument();
    expect(principal.className).not.toContain("border-alert/60");
    expect(within(nomina).getByText("Ahorros")).toBeInTheDocument();
  });

  it("deleting a savings account patches the remaining ids and refreshes /me", async () => {
    savingsIds = ["a1", "a2"];
    window.confirm = vi.fn(() => true);
    renderSection();
    const row = await accountRow("Principal");

    fireEvent.click(within(row).getByRole("button", { name: "Eliminar: Principal" }));

    await waitFor(() => expect(deleteCalls).toContain("a1"));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ savings_account_ids: ["a2"] });
    await waitFor(() => expect(screen.queryByText("Principal")).not.toBeInTheDocument());
    const nomina = await accountRow("Nómina");
    expect(within(nomina).getByText("Ahorros")).toBeInTheDocument();
    await waitFor(() => expect(meGets).toBeGreaterThanOrEqual(2));
  });

  it("leaves every row plain and sends no PATCH when no savings are marked", async () => {
    renderSection();
    const principal = await accountRow("Principal");
    const nomina = await accountRow("Nómina");
    expect(screen.queryByText("Ahorros")).not.toBeInTheDocument();
    for (const row of [principal, nomina]) {
      expect(row.className).not.toContain("border-alert/60");
      expect(row.className).not.toContain("bg-alert/10");
    }
    expect(patches).toHaveLength(0);
    expect(
      within(principal).getByRole("button", { name: "Marcar como ahorros: Principal" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("ignores stale preference ids and never sends them back", async () => {
    savingsIds = ["ghost"];
    renderSection();
    const principal = await accountRow("Principal");
    expect(screen.queryByText("Ahorros")).not.toBeInTheDocument();
    expect(principal.className).not.toContain("border-alert/60");

    fireEvent.click(
      within(principal).getByRole("button", { name: "Marcar como ahorros: Principal" }),
    );

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ savings_account_ids: ["a1"] });
  });

  it("surfaces a Spanish error when saving the savings selection fails", async () => {
    patchMode = "fail";
    renderSection();
    const row = await accountRow("Principal");

    fireEvent.click(
      within(row).getByRole("button", { name: "Marcar como ahorros: Principal" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo guardar la selección de ahorros",
    );
    const toggle = within(row).getByRole("button", { name: "Marcar como ahorros: Principal" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).not.toBeDisabled();
    expect(within(row).queryByText("Ahorros")).not.toBeInTheDocument();
  });
});
