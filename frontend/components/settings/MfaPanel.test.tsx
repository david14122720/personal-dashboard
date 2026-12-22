import { createElement as h } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

import MfaPanel from "@/components/settings/MfaPanel";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

let mfaEnabled = false;
let statusFailure = false;
let setupFailure: "not-configured" | "conflict" | null = null;
const seenSetupBodies: unknown[] = [];
const seenEnableBodies: unknown[] = [];
const seenDisableBodies: unknown[] = [];

const server = setupServer(
  http.get("http://test.local/api/me", () =>
    HttpResponse.json({ id: "u1", email: "you@example.com", display_name: "You" }),
  ),
  http.get("http://test.local/api/mfa/status", () => {
    if (statusFailure) {
      return HttpResponse.json({ code: "INTERNAL", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json({ enabled: mfaEnabled });
  }),
  http.post("http://test.local/api/mfa/setup", async ({ request }) => {
    seenSetupBodies.push(await request.json());
    if (setupFailure === "not-configured") {
      return HttpResponse.json(
        { code: "MFA_NOT_CONFIGURED", message: "MFA encryption key is not configured" },
        { status: 503 },
      );
    }
    if (setupFailure === "conflict") {
      return HttpResponse.json(
        { code: "CONFLICT", message: "MFA is already enabled" },
        { status: 409 },
      );
    }
    return HttpResponse.json({
      secret: "JBSWY3DPEHPK3PXP",
      otpauth_uri:
        "otpauth://totp/ControlDeck:you@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ControlDeck",
    });
  }),
  http.post("http://test.local/api/mfa/enable", async ({ request }) => {
    const body = (await request.json()) as { code: string };
    seenEnableBodies.push(body);
    if (body.code === "123456") {
      mfaEnabled = true;
      return HttpResponse.json({ recovery_codes: ["AAAA-1111", "BBBB-2222"] });
    }
    return HttpResponse.json({ code: "INVALID_CODE", message: "Invalid code" }, { status: 400 });
  }),
  http.post("http://test.local/api/mfa/disable", async ({ request }) => {
    const body = (await request.json()) as { password: string; code: string };
    seenDisableBodies.push(body);
    if (body.password === "secret" && body.code === "123456") {
      mfaEnabled = false;
      return HttpResponse.json({ disabled: true });
    }
    return HttpResponse.json(
      { code: "INVALID_CREDENTIALS", message: "Invalid password or code" },
      { status: 400 },
    );
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  mfaEnabled = false;
  statusFailure = false;
  setupFailure = null;
  seenSetupBodies.length = 0;
  seenEnableBodies.length = 0;
  seenDisableBodies.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

function renderPanel() {
  return render(h(MfaPanel, null));
}

describe("MfaPanel enrollment (S8)", () => {
  it("shows the start control when MFA is disabled", async () => {
    renderPanel();
    expect(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Desactivar verificación en dos pasos" }),
    ).toBeNull();
  });

  it("starts setup, shows secret and otpauth URI, enables and shows recovery codes once", async () => {
    const view = renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    );

    expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
    expect(
      screen.getByText(
        "otpauth://totp/ControlDeck:you@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ControlDeck",
      ),
    ).toBeInTheDocument();
    expect(seenSetupBodies).toEqual([{}]);

    fireEvent.change(screen.getByLabelText("Código de 6 dígitos"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Activar" }));

    expect(await screen.findByText("AAAA-1111")).toBeInTheDocument();
    expect(screen.getByText("BBBB-2222")).toBeInTheDocument();
    expect(screen.getByText(/Guardá estos códigos en un lugar seguro/)).toBeInTheDocument();
    expect(seenEnableBodies).toEqual([{ code: "123456" }]);
    expect(
      screen.getByRole("button", { name: "Desactivar verificación en dos pasos" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Ya los guardé" }));
    expect(screen.queryByText("AAAA-1111")).toBeNull();

    // A reload reads the enabled status but never receives the one-shot codes.
    view.unmount();
    renderPanel();
    expect(
      await screen.findByRole("button", { name: "Desactivar verificación en dos pasos" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("AAAA-1111")).toBeNull();
  });

  it("disables MFA with password and current code", async () => {
    mfaEnabled = true;
    renderPanel();

    const password = await screen.findByLabelText("Contraseña");
    fireEvent.change(password, { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText("Código actual o de recuperación"), {
      target: { value: "123456" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Desactivar verificación en dos pasos" }),
    );

    expect(await screen.findByText("Verificación en dos pasos desactivada.")).toBeInTheDocument();
    expect(seenDisableBodies).toEqual([{ password: "secret", code: "123456" }]);
    expect(
      screen.getByRole("button", { name: "Activar verificación en dos pasos" }),
    ).toBeInTheDocument();
  });
});

describe("MfaPanel error paths (S8)", () => {
  it("shows the status load error and retries", async () => {
    statusFailure = true;
    renderPanel();

    expect(
      await screen.findByText("No se pudo cargar el estado de la verificación en dos pasos."),
    ).toBeInTheDocument();

    statusFailure = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));

    expect(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    ).toBeInTheDocument();
  });

  it("surfaces a 503 MFA_NOT_CONFIGURED setup failure", async () => {
    setupFailure = "not-configured";
    renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    );

    expect(
      await screen.findByText(
        "El servidor no tiene configurada la clave de cifrado para MFA. Avisá al administrador.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("JBSWY3DPEHPK3PXP")).toBeNull();
  });

  it("keeps setup open when enabling fails with a bad code", async () => {
    renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    );
    await screen.findByText("JBSWY3DPEHPK3PXP");
    fireEvent.change(screen.getByLabelText("Código de 6 dígitos"), {
      target: { value: "000000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Activar" }));

    expect(
      await screen.findByText("No se pudo activar. Revisá el código e intentá de nuevo."),
    ).toBeInTheDocument();
    expect(screen.getByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
    expect(screen.queryByText("AAAA-1111")).toBeNull();
  });

  it("shows an error and keeps the disable form when disabling fails", async () => {
    mfaEnabled = true;
    renderPanel();

    fireEvent.change(await screen.findByLabelText("Contraseña"), {
      target: { value: "wrong" },
    });
    fireEvent.change(screen.getByLabelText("Código actual o de recuperación"), {
      target: { value: "000000" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Desactivar verificación en dos pasos" }),
    );

    expect(
      await screen.findByText("No se pudo desactivar. Revisá la contraseña y el código."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Desactivar verificación en dos pasos" }),
      ).toBeInTheDocument(),
    );
  });
});

describe("E5 MFA action guards", () => {
  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  function dispatchTwice(element: HTMLElement, event: string): void {
    act(() => {
      if (event === "submit") {
        element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      } else {
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
    });
  }

  it("starts setup once on a double click", async () => {
    const releases: Array<() => void> = [];
    server.use(
      http.post("http://test.local/api/mfa/setup", async ({ request }) => {
        seenSetupBodies.push(await request.json());
        await new Promise<void>((resolve) => releases.push(resolve));
        return HttpResponse.json({
          secret: "JBSWY3DPEHPK3PXP",
          otpauth_uri:
            "otpauth://totp/ControlDeck:you@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ControlDeck",
        });
      }),
    );
    renderPanel();
    const start = await screen.findByRole("button", {
      name: "Activar verificación en dos pasos",
    });
    dispatchTwice(start, "click");
    await waitFor(() => expect(releases.length).toBeGreaterThan(0));
    await settle();
    expect(releases).toHaveLength(1);
    expect(seenSetupBodies).toHaveLength(1);
    await act(async () => {
      releases.forEach((resolve) => resolve());
    });
    expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
  });

  it("enables once when the enable form is submitted twice in the same tick", async () => {
    renderPanel();
    fireEvent.click(
      await screen.findByRole("button", { name: "Activar verificación en dos pasos" }),
    );
    expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Código de 6 dígitos"), {
      target: { value: "123456" },
    });
    const form = screen.getByRole("button", { name: "Activar" }).closest("form");
    expect(form).not.toBeNull();
    dispatchTwice(form!, "submit");
    expect(await screen.findByText("AAAA-1111")).toBeInTheDocument();
    await settle();
    expect(seenEnableBodies).toHaveLength(1);
  });

  it("disables once when the disable form is submitted twice in the same tick", async () => {
    mfaEnabled = true;
    renderPanel();
    const password = await screen.findByLabelText("Contraseña");
    fireEvent.change(password, { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText("Código actual o de recuperación"), {
      target: { value: "123456" },
    });
    const form = screen
      .getByRole("button", { name: "Desactivar verificación en dos pasos" })
      .closest("form");
    expect(form).not.toBeNull();
    dispatchTwice(form!, "submit");
    expect(
      await screen.findByText("Verificación en dos pasos desactivada."),
    ).toBeInTheDocument();
    await settle();
    expect(seenDisableBodies).toHaveLength(1);
  });
});
