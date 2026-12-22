import { createElement as h } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

import ApiTokensPanel from "@/components/settings/ApiTokensPanel";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

interface Row {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

function row(id: string, name: string, overrides: Partial<Row> = {}): Row {
  return {
    id,
    name,
    prefix: "pd_Ab12Cd",
    scopes: ["read", "write"],
    expires_at: "2026-10-18T00:00:00Z",
    last_used_at: null,
    revoked_at: null,
    created_at: "2026-09-18T00:00:00Z",
    ...overrides,
  };
}

let rows: Row[] = [
  row("11111111-1111-1111-1111-111111111111", "cli"),
  row("22222222-2222-2222-2222-222222222222", "sync"),
];
const createBodies: unknown[] = [];
let revokeAllCalls = 0;
let revokeAllFailure = false;

const server = setupServer(
  // S5: the panel gate probes GET /api/me; a 200 models the pd_session cookie.
  http.get("http://test.local/api/me", () =>
    HttpResponse.json({ id: "u1", email: "you@example.com", display_name: "You" }),
  ),
  http.get("http://test.local/api/tokens", () => HttpResponse.json(rows)),
  http.post("http://test.local/api/tokens", async ({ request }) => {
    const body = (await request.json()) as {
      name: string;
      expires_in_days?: number;
      scopes?: string[];
    };
    createBodies.push(body);
    return HttpResponse.json(
      {
        id: "33333333-3333-3333-3333-333333333333",
        name: body.name,
        token: "pd_newRawSecret",
        prefix: "pd_newRaw",
        scopes: body.scopes ?? ["read", "write"],
        expires_at: body.expires_in_days ? "2026-10-18T00:00:00Z" : null,
      },
      { status: 201 },
    );
  }),
  http.delete("http://test.local/api/tokens", () => {
    revokeAllCalls += 1;
    if (revokeAllFailure) {
      return HttpResponse.json({ code: "INTERNAL", message: "boom" }, { status: 500 });
    }
    // F-13 revoke-all: every live row is closed, and the count is what the call
    // reports (a repeat answers 0, the statement only matches live rows).
    const live = rows.filter((r) => r.revoked_at === null).length;
    rows = rows.map((r) =>
      r.revoked_at === null ? { ...r, revoked_at: "2026-09-19T00:00:00Z" } : r,
    );
    return HttpResponse.json({ revoked: live });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  document.title = "";
  rows = [row("11111111-1111-1111-1111-111111111111", "cli"), row("22222222-2222-2222-2222-222222222222", "sync")];
  createBodies.length = 0;
  revokeAllCalls = 0;
  revokeAllFailure = false;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

function renderPanel() {
  return render(h(ApiTokensPanel, null));
}

describe("ApiTokensPanel scopes (S7)", () => {
  it("checks Lectura and Escritura by default and sends both on create", async () => {
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    const read = screen.getByLabelText("Lectura") as HTMLInputElement;
    const write = screen.getByLabelText("Escritura") as HTMLInputElement;
    expect(read.checked).toBe(true);
    expect(write.checked).toBe(true);

    fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
      target: { value: "scoped" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Crear token" }));

    await screen.findByText("Token creado");
    expect(createBodies).toEqual([
      { name: "scoped", expires_in_days: 180, scopes: ["read", "write"] },
    ]);
  });

  it("requires at least one scope and sends only the selected scopes", async () => {
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
      target: { value: "solo lectura" },
    });
    fireEvent.click(screen.getByLabelText("Lectura"));
    fireEvent.click(screen.getByLabelText("Escritura"));
    fireEvent.click(screen.getByRole("button", { name: "Crear token" }));

    expect(await screen.findByText("Elegí al menos un permiso.")).toBeInTheDocument();
    expect(createBodies).toEqual([]);

    fireEvent.click(screen.getByLabelText("Lectura"));
    fireEvent.click(screen.getByRole("button", { name: "Crear token" }));

    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(createBodies[0]).toEqual({
      name: "solo lectura",
      expires_in_days: 180,
      scopes: ["read"],
    });
  });

  it("displays each token's scopes in the list", async () => {
    rows = [
      row("11111111-1111-1111-1111-111111111111", "cli", { scopes: ["read"] }),
      row("22222222-2222-2222-2222-222222222222", "sync", { scopes: ["read", "write"] }),
      row("33333333-3333-3333-3333-333333333333", "legacy", { scopes: [] }),
    ];
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    const list = screen.getByRole("list");
    expect(within(list).getByText("Lectura")).toBeInTheDocument();
    expect(within(list).getByText("Lectura, Escritura")).toBeInTheDocument();
    expect(within(list).getByText("Sin permisos")).toBeInTheDocument();
  });
});

describe("ApiTokensPanel revoke-all (F-13)", () => {
  it("closes every token after one confirmation and reports the count", async () => {
    rows = [row("11111111-1111-1111-1111-111111111111", "cli"), row("22222222-2222-2222-2222-222222222222", "sync")];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revocar todos" }));

    expect(confirm).toHaveBeenCalledWith(
      "¿Revocar todos tus tokens? Las automatizaciones que los usan dejarán de funcionar.",
    );
    expect(await screen.findByText("2 token(s) revocados.")).toBeInTheDocument();
    expect(revokeAllCalls).toBe(1);
    // The list is re-read, so both rows now report the revoked state.
    expect(await screen.findAllByText("Revocado")).toHaveLength(2);
    // Nothing live is left: the control is not offered again.
    expect(screen.getByRole("button", { name: "Revocar todos" })).toBeDisabled();
  });

  it("does nothing when the confirmation is dismissed", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revocar todos" }));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(revokeAllCalls).toBe(0);
    expect(screen.queryByText(/token\(s\) revocados/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revocar todos" })).toBeEnabled();
  });

  it("surfaces a failed revoke-all without touching the list", async () => {
    revokeAllFailure = true;
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revocar todos" }));

    expect(
      await screen.findByText("No se pudieron revocar los tokens. Inténtalo de nuevo."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/token\(s\) revocados/)).not.toBeInTheDocument();
    expect(screen.queryByText("Revocado")).not.toBeInTheDocument();
  });

  it("is unavailable when every listed token is already revoked", async () => {
    rows = [
      row("11111111-1111-1111-1111-111111111111", "cli", {
        revoked_at: "2026-09-19T00:00:00Z",
      }),
    ];
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revocar todos" })).toBeDisabled();
  });

  it("never offers a lifetime above the 180-day cap", async () => {
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();
    const select = screen.getByLabelText("Expiración") as HTMLSelectElement;
    const options = Array.from(select.options).map((option) => option.textContent);
    expect(options).toEqual(["30 días", "90 días", "180 días"]);
    // F-01/A6: no unbounded option, and nothing the API would reject with 422.
    expect(options.some((label) => label === "Nunca")).toBe(false);
    expect(options.some((label) => label?.includes("365"))).toBe(false);
    expect(select.value).toBe("180");
  });
});

describe("E5 token create guard and post-create refresh", () => {
  it("creates one token when the form is submitted twice in the same tick", async () => {
    const releases: Array<() => void> = [];
    server.use(
      http.post("http://test.local/api/tokens", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        createBodies.push(body);
        await new Promise<void>((resolve) => releases.push(resolve));
        return HttpResponse.json(
          {
            id: "33333333-3333-3333-3333-333333333333",
            name: body.name,
            token: "pd_newRawSecret",
            prefix: "pd_newRaw",
            scopes: ["read", "write"],
            expires_at: "2026-10-18T00:00:00Z",
          },
          { status: 201 },
        );
      }),
    );
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
      target: { value: "doble" },
    });
    const form = screen.getByRole("button", { name: "Crear token" }).closest("form");
    expect(form).not.toBeNull();
    act(() => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => expect(releases.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(releases).toHaveLength(1);
    expect(createBodies).toHaveLength(1);
    await act(async () => {
      releases.forEach((resolve) => resolve());
    });
    expect(await screen.findByText("Token creado")).toBeInTheDocument();
  });

  it("does not report create failed when the post-create list refresh fails", async () => {
    renderPanel();
    expect(await screen.findByText("cli")).toBeInTheDocument();
    let listFetches = 0;
    server.use(
      http.get("http://test.local/api/tokens", () => {
        listFetches += 1;
        return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
      }),
    );
    fireEvent.change(screen.getByPlaceholderText("Ej. CLI personal"), {
      target: { value: "refresh-fail" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Crear token" }));

    expect(await screen.findByText("Token creado")).toBeInTheDocument();
    expect(screen.getByText("pd_newRawSecret")).toBeInTheDocument();
    await waitFor(() => expect(listFetches).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByText("Token creado")).toBeInTheDocument();
    expect(
      screen.queryByText("No se pudo crear el token. Revisa los datos e inténtalo de nuevo."),
    ).not.toBeInTheDocument();
  });
});
