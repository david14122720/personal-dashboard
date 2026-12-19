import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import LoginPage from "./page";
import { resetAuthRedirectForTests, setLoginNavigator } from "@/lib/api/client";

// S3c: only a root-relative base is honoured; the MSW handlers below are
// root-relative as well, so they resolve against the jsdom document origin.
process.env.NEXT_PUBLIC_API_URL = "/api";

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/login/",
}));

interface LoginBody {
  email: string;
  password: string;
  remember_me?: boolean;
}

interface MfaBody {
  challenge_token: string;
  code: string;
}

const loginBodies: LoginBody[] = [];
const mfaBodies: MfaBody[] = [];
let mfaCalls = 0;
let meCalls = 0;

const server = setupServer(
  // S5: the browser session is the HttpOnly cookie set by POST /login; the
  // response body carries only the expiry.
  http.post("/api/login", async ({ request }) => {
    const body = (await request.json()) as LoginBody;
    loginBodies.push(body);
    if (body.email === "you@example.com" && body.password === "secret") {
      return HttpResponse.json({ expires_at: "2026-09-08T00:00:00Z" }, {
        headers: { "Set-Cookie": "pd_session=session-token; HttpOnly; SameSite=Strict; Path=/" },
      });
    }
    if (body.email === "mfa@example.com" && body.password === "secret") {
      return HttpResponse.json({ mfa_required: true, challenge_token: "challenge-abc" });
    }
    return HttpResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Invalid credentials" } },
      { status: 401 },
    );
  }),
  http.post("/api/login/mfa", async ({ request }) => {
    mfaCalls += 1;
    const body = (await request.json()) as MfaBody;
    mfaBodies.push(body);
    if (body.challenge_token === "challenge-abc" && body.code === "123456") {
      return HttpResponse.json({ expires_at: "2026-09-08T00:00:00Z" }, {
        headers: { "Set-Cookie": "pd_session=session-token; HttpOnly; SameSite=Strict; Path=/" },
      });
    }
    return HttpResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Invalid code" } },
      { status: 401 },
    );
  }),
  // No cookie by default in this harness: the mount probe finds no session.
  http.get("/api/me", () => {
    meCalls += 1;
    return HttpResponse.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  localStorage.clear();
  replace.mockClear();
  loginBodies.length = 0;
  mfaBodies.length = 0;
  mfaCalls = 0;
  meCalls = 0;
  resetAuthRedirectForTests();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

/** jsdom cannot store the HttpOnly response cookie; this seam only keeps the
 * 401 probe from attempting a real navigation. */
function renderLogin() {
  setLoginNavigator(vi.fn());
  return render(<LoginPage />);
}

function submit(email: string, password: string, remember = false) {
  fireEvent.change(screen.getByLabelText("Correo electrónico"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Contraseña"), { target: { value: password } });
  if (remember) fireEvent.click(screen.getByLabelText("Recordarme"));
  fireEvent.click(screen.getByRole("button", { name: "Iniciar sesión" }));
}

describe("login screen copy", () => {
  it("never claims encryption the deployment does not provide (audit F-01)", () => {
    renderLogin();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/cifrad/i);
    expect(text).not.toMatch(/extremo a extremo/i);
    expect(text).toContain("Sesión privada guardada sólo en este navegador");
  });
});

describe("login screen auth flow", () => {
  it("signs in through the session cookie and routes to the dashboard", async () => {
    renderLogin();

    submit("you@example.com", "secret");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/"));
    // S5: no token ever lands in JS storage.
    expect(localStorage.getItem("dashboard-token")).toBeNull();
  });

  it("renders an unchecked Recordarme checkbox by default and posts remember_me: false", async () => {
    renderLogin();

    const remember = screen.getByLabelText("Recordarme") as HTMLInputElement;
    expect(remember.type).toBe("checkbox");
    expect(remember.checked).toBe(false);

    submit("you@example.com", "secret");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/"));
    expect(loginBodies.at(-1)).toEqual({
      email: "you@example.com",
      password: "secret",
      remember_me: false,
    });
    expect(localStorage.getItem("dashboard-token")).toBeNull();
  });

  it("posts remember_me: true when Recordarme is checked", async () => {
    renderLogin();

    submit("you@example.com", "secret", true);
    expect((screen.getByLabelText("Recordarme") as HTMLInputElement).checked).toBe(true);

    await waitFor(() => expect(loginBodies.length).toBe(1));
    expect(loginBodies[0]).toEqual({
      email: "you@example.com",
      password: "secret",
      remember_me: true,
    });
  });

  it("shows an alert on invalid credentials without storing a token", async () => {
    renderLogin();

    submit("you@example.com", "wrong");

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(localStorage.getItem("dashboard-token")).toBeNull();
    expect(replace).not.toHaveBeenCalledWith("/dashboard/");
  });

  it("shows only generic copy for a 500 whose body carries internal text (S3a)", async () => {
    server.use(
      http.post("/api/login", () =>
        HttpResponse.json(
          {
            code: "INTERNAL_ERROR",
            message:
              "connection to postgres://fake-user:fake-password@db.invalid:5432/test_db failed",
          },
          { status: 500 },
        ),
      ),
    );
    renderLogin();

    submit("you@example.com", "secret");

    const alert = await screen.findByRole("alert");
    // The client's `serverMessage` gate only forwards VALIDATION_ERROR and
    // CONFLICT copy; internal text must never reach the DOM.
    expect(alert).toHaveTextContent("No se pudo iniciar sesión. Inténtalo de nuevo.");
    expect(alert.textContent).not.toContain("postgres://");
    expect(alert.textContent).not.toContain("hunter2");
  });

  it("does not echo the server's 401 message verbatim (S3a)", async () => {
    renderLogin();

    submit("you@example.com", "wrong");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo iniciar sesión. Inténtalo de nuevo.");
    expect(alert.textContent).not.toContain("Invalid credentials");
  });

  it("skips the form when the session cookie is already valid", async () => {
    server.use(
      http.get("/api/me", () => {
        meCalls += 1;
        return HttpResponse.json({ id: "u1", email: "you@example.com", display_name: "You" });
      }),
    );
    renderLogin();

    await waitFor(() => expect(meCalls).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/"));
  });

  it("stays on the login screen when there is no session", async () => {
    renderLogin();

    await waitFor(() => expect(meCalls).toBeGreaterThanOrEqual(1));
    expect(replace).not.toHaveBeenCalledWith("/dashboard/");
  });
});

describe("login screen MFA step (S8)", () => {
  function submitMfaCode(code: string) {
    fireEvent.change(screen.getByLabelText("Código de verificación"), {
      target: { value: code },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verificar" }));
  }

  it("shows the second step on an MFA challenge and completes it with a valid code", async () => {
    renderLogin();

    submit("mfa@example.com", "secret");

    const codeInput = await screen.findByLabelText("Código de verificación");
    expect(codeInput).toBeInTheDocument();
    expect(screen.queryByLabelText("Correo electrónico")).toBeNull();
    expect(replace).not.toHaveBeenCalled();

    submitMfaCode("123456");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/"));
    expect(mfaBodies).toEqual([{ challenge_token: "challenge-abc", code: "123456" }]);
    expect(mfaCalls).toBe(1);
    expect(localStorage.getItem("dashboard-token")).toBeNull();
  });

  it("shows a generic error on an invalid MFA code without leaving the step", async () => {
    renderLogin();

    submit("mfa@example.com", "secret");
    await screen.findByLabelText("Código de verificación");

    submitMfaCode("000000");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo verificar el código. Intentá de nuevo.");
    expect(alert.textContent).not.toContain("Invalid code");
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Código de verificación")).toBeInTheDocument();
  });

  it("lets the user go back to email and password", async () => {
    renderLogin();

    submit("mfa@example.com", "secret");
    await screen.findByLabelText("Código de verificación");

    fireEvent.click(screen.getByRole("button", { name: "Volver" }));

    expect(screen.getByLabelText("Correo electrónico")).toBeInTheDocument();
    expect(screen.getByLabelText("Contraseña")).toBeInTheDocument();
    expect(screen.queryByLabelText("Código de verificación")).toBeNull();
    expect(mfaCalls).toBe(0);
  });
});

describe("login screen control deck visuals", () => {
  it("toggles password visibility with an accessible button", () => {
    renderLogin();

    const password = screen.getByLabelText("Contraseña") as HTMLInputElement;
    expect(password.type).toBe("password");

    fireEvent.click(screen.getByRole("button", { name: "Mostrar contraseña" }));
    expect(password.type).toBe("text");

    fireEvent.click(screen.getByRole("button", { name: "Ocultar contraseña" }));
    expect(password.type).toBe("password");
  });

  it("drops the EN LÍNEA badge and keeps no password-recovery link", () => {
    renderLogin();

    // S1/S2: the static status pill (and its role) is gone from the header.
    expect(screen.queryByText("EN LÍNEA")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("v0.1.0")).toBeInTheDocument();

    // The app still has no password-recovery flow, so no anchor claims one.
    expect(screen.queryByRole("link", { name: "¿Olvidaste tu contraseña?" })).toBeNull();

    expect(
      // Audit F-01: the LAN deployment is plain HTTP, so the old
      // "end-to-end encryption" claim was untrue; the note now states where
      // the session lives instead.
      screen.getByText("Sesión privada guardada sólo en este navegador"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Control Deck • Panel de administración y gestión privada"),
    ).toBeInTheDocument();
  });
});

describe("login screen brand logo", () => {
  it("renders the official logo inside the square glow tile", () => {
    const { container } = renderLogin();

    const logo = container.querySelector('img[src="/logo.svg"]');
    expect(logo).not.toBeNull();
    expect(logo!.getAttribute("alt")).toBe("Control Deck");
    // Aspect-ratio 1:1 container (h-12 w-12 glow tile).
    expect(logo!.parentElement).toHaveClass("h-12");
    expect(logo!.parentElement).toHaveClass("w-12");
  });
});
