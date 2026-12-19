import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
  ApiError,
  LOGOUT_TIMEOUT_MS,
  apiBaseUrl,
  apiGet,
  apiPatch,
  checkSession,
  isMfaChallenge,
  login,
  loginMfa,
  logout,
  resetAuthRedirectForTests,
  serverMessage,
  setLoginNavigator,
  toApiError,
} from "./client";

// S3c: only a root-relative base is honoured, so the harness configures the
// same `/api` prefix the app ships with. MSW handlers below are root-relative
// too, so they match whichever document origin jsdom reports.
process.env.NEXT_PUBLIC_API_URL = "/api";

const seenAuthHeaders: (string | null)[] = [];
const seenPatchAuth: (string | null)[] = [];
const seenPatchBodies: unknown[] = [];
const seenPatchContentTypes: (string | null)[] = [];
const seenLoginBodies: { email: string; password: string; remember_me?: boolean }[] = [];
const seenMfaBodies: { challenge_token: string; code: string }[] = [];
let loginCalls = 0;
let mfaLoginCalls = 0;
let logoutCalls = 0;
let meCalls = 0;
const seenLogoutAuth: (string | null)[] = [];

const server = setupServer(
  http.get("/api/secure", ({ request }) => {
    seenAuthHeaders.push(request.headers.get("Authorization"));
    return HttpResponse.json({ ok: true });
  }),
  http.get("/api/me", ({ request }) => {
    meCalls += 1;
    seenAuthHeaders.push(request.headers.get("Authorization"));
    return HttpResponse.json({
      id: "11111111-1111-1111-1111-111111111111",
      email: "you@example.com",
      display_name: "You",
      preferences: { currency_code: "COP", locale: "es-CO", timezone: "America/Bogota" },
    });
  }),
  http.get("/api/expired", () => {
    return HttpResponse.json(
      { code: "UNAUTHORIZED", message: "Session expired" },
      { status: 401 },
    );
  }),
  http.post("/api/login", async ({ request }) => {
    loginCalls += 1;
    const body = (await request.json()) as {
      email: string;
      password: string;
      remember_me?: boolean;
    };
    seenLoginBodies.push(body);
    if (body.email === "you@example.com" && body.password === "secret") {
      // S5: the session token never reaches JS — only the cookie and this TTL.
      return HttpResponse.json({ expires_at: "2026-09-08T00:00:00Z" }, {
        headers: { "Set-Cookie": "pd_session=session-token; HttpOnly; SameSite=Strict; Path=/" },
      });
    }
    if (body.email === "mfa@example.com" && body.password === "secret") {
      // S8: no session cookie yet; this is only a challenge.
      return HttpResponse.json({ mfa_required: true, challenge_token: "challenge-abc" });
    }
    return HttpResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Invalid credentials" } },
      { status: 401 },
    );
  }),
  http.post("/api/login/mfa", async ({ request }) => {
    mfaLoginCalls += 1;
    const body = (await request.json()) as { challenge_token: string; code: string };
    seenMfaBodies.push(body);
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
  http.patch("/api/prefs", async ({ request }) => {
    seenPatchAuth.push(request.headers.get("Authorization"));
    seenPatchContentTypes.push(request.headers.get("Content-Type"));
    seenPatchBodies.push(await request.json());
    return HttpResponse.json({ ok: true });
  }),
  http.patch("/api/expired-patch", () => {
    return HttpResponse.json({ code: "UNAUTHORIZED", message: "Session expired" }, { status: 401 });
  }),
  http.patch("/api/invalid-patch", () => {
    return HttpResponse.json({ code: "VALIDATION", message: "bad layout" }, { status: 422 });
  }),
  http.post("/api/logout", ({ request }) => {
    logoutCalls += 1;
    seenLogoutAuth.push(request.headers.get("Authorization"));
    return HttpResponse.json({ ok: true });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  window.history.replaceState(null, "", "/");
  seenAuthHeaders.length = 0;
  seenPatchAuth.length = 0;
  seenPatchBodies.length = 0;
  seenPatchContentTypes.length = 0;
  seenLoginBodies.length = 0;
  seenMfaBodies.length = 0;
  loginCalls = 0;
  mfaLoginCalls = 0;
  logoutCalls = 0;
  meCalls = 0;
  seenLogoutAuth.length = 0;
  resetAuthRedirectForTests();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

function mockRedirect() {
  const assign = vi.fn();
  setLoginNavigator(assign);
  return assign;
}

describe("cookie-backed session (S5)", () => {
  it("apiFetch never reads or writes localStorage and sends no Authorization header", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");

    await apiGet<{ ok: boolean }>("/secure");

    // The browser carries the pd_session cookie; JS carries no credential.
    // (MSW itself probes localStorage["debugLevel"], so only the session key
    // is asserted absent instead of "no read at all".)
    const readKeys = getItem.mock.calls.map(([key]) => key);
    expect(readKeys).not.toContain("dashboard-token");
    expect(seenAuthHeaders).toEqual([null]);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it("ignores a legacy dashboard-token left in localStorage", async () => {
    localStorage.setItem("dashboard-token", "stale-token");

    await apiGet<{ ok: boolean }>("/secure");

    expect(seenAuthHeaders).toEqual([null]);
    localStorage.removeItem("dashboard-token");
  });

  it("relies on the default same-origin credentials", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await apiGet<{ ok: boolean }>("/secure");

    const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit | undefined;
    // No explicit override: the browser default (`same-origin`) sends the
    // HttpOnly cookie, and `include` would widen it to every origin.
    expect(init?.credentials).toBeUndefined();
  });
});

describe("single-flight 401 redirect", () => {
  it("redirects once for concurrent 401s", async () => {
    const assign = mockRedirect();

    const results = await Promise.allSettled([
      apiGet("/expired"),
      apiGet("/expired"),
      apiGet("/expired"),
    ]);

    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith("/login/");
  });

  it("rejects with an UNAUTHORIZED ApiError", async () => {
    mockRedirect();
    await expect(apiGet("/expired")).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "UNAUTHORIZED",
    });
  });

  it("does not navigate when the 401 happens on the login page", async () => {
    window.history.replaceState(null, "", "/login/");
    const assign = mockRedirect();

    await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

    // Redirecting to /login/ from /login/ would reload the page forever.
    expect(assign).not.toHaveBeenCalled();
  });

  it.each(["/login", "/login/"])(
    "does not navigate when the exact login path is %s (S3b)",
    async (path) => {
      window.history.replaceState(null, "", path);
      const assign = mockRedirect();

      await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

      expect(assign).not.toHaveBeenCalled();
    },
  );

  it("still redirects on /login-anything, which only shares the prefix (S3b)", async () => {
    window.history.replaceState(null, "", "/login-anything");
    const assign = mockRedirect();

    await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

    // `startsWith("/login")` used to suppress the redirect on any sibling
    // path; the login-route exemption must be an exact path match.
    expect(assign).toHaveBeenCalledWith("/login/");
  });

  it.each(["/login/reset", "/login-help"])(
    "still redirects on the nested path %s (S3b)",
    async (path) => {
      window.history.replaceState(null, "", path);
      const assign = mockRedirect();

      await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

      expect(assign).toHaveBeenCalledWith("/login/");
    },
  );

  it("still redirects on a later 401 after a 401 on the login page", async () => {
    // Regression (endurecimiento fase 2 review): the login-page 401 must not
    // latch the redirect guard. After a client-side login the tab is on
    // /dashboard/ and a real expiry must still send the user to /login/.
    window.history.replaceState(null, "", "/login/");
    mockRedirect();
    await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

    window.history.replaceState(null, "", "/dashboard/");
    const assign = mockRedirect();
    await expect(apiGet("/expired")).rejects.toMatchObject({ status: 401 });

    expect(assign).toHaveBeenCalledWith("/login/");
  });
});

describe("login auth flow", () => {
  it("returns only expires_at and stores nothing", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const data = await login("you@example.com", "secret");

    expect(data).toEqual({ expires_at: "2026-09-08T00:00:00Z" });
    expect(data).not.toHaveProperty("token");
    const readKeys = getItem.mock.calls.map(([key]) => key);
    expect(readKeys).not.toContain("dashboard-token");
    expect(setItem).not.toHaveBeenCalled();
    expect(loginCalls).toBe(1);
  });

  it("sends remember_me: false by default", async () => {
    await login("you@example.com", "secret");
    expect(seenLoginBodies).toEqual([
      { email: "you@example.com", password: "secret", remember_me: false },
    ]);
  });

  it("sends remember_me: true when the caller asks for the long session", async () => {
    await login("you@example.com", "secret", true);
    expect(seenLoginBodies).toEqual([
      { email: "you@example.com", password: "secret", remember_me: true },
    ]);
  });

  it("throws UNAUTHORIZED and stores nothing on bad credentials", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await expect(login("you@example.com", "wrong")).rejects.toMatchObject({
      status: 401,
    });
    expect(setItem).not.toHaveBeenCalled();
  });

  it("returns the MFA challenge without an expires_at", async () => {
    const data = await login("mfa@example.com", "secret");
    expect(data).toEqual({ mfa_required: true, challenge_token: "challenge-abc" });
    expect(isMfaChallenge(data)).toBe(true);
    expect(data).not.toHaveProperty("expires_at");
  });

  it("does not trigger the global 401 redirect on bad credentials", async () => {
    window.history.replaceState(null, "", "/dashboard/");
    const assign = mockRedirect();

    await expect(login("you@example.com", "wrong")).rejects.toMatchObject({ status: 401 });

    expect(assign).not.toHaveBeenCalled();
  });
});

describe("login MFA step (S8)", () => {
  it("completes the challenge and returns the session expiry", async () => {
    const data = await loginMfa("challenge-abc", "123456");
    expect(data).toEqual({ expires_at: "2026-09-08T00:00:00Z" });
    expect(mfaLoginCalls).toBe(1);
    expect(seenMfaBodies).toEqual([{ challenge_token: "challenge-abc", code: "123456" }]);
  });

  it("throws UNAUTHORIZED for a bad code without redirecting", async () => {
    window.history.replaceState(null, "", "/dashboard/");
    const assign = mockRedirect();

    await expect(loginMfa("challenge-abc", "000000")).rejects.toMatchObject({
      status: 401,
    });

    expect(assign).not.toHaveBeenCalled();
  });
});

describe("apiPatch (PR1 RED)", () => {
  it("sends JSON with no Authorization header and parses the response", async () => {
    const body = { dashboard_layout: { widgets: [] } };
    const data = await apiPatch<{ ok: boolean }>("/prefs", body);
    expect(data).toEqual({ ok: true });
    expect(seenPatchAuth).toEqual([null]);
    expect(seenPatchContentTypes[0]).toContain("application/json");
    expect(seenPatchBodies).toEqual([body]);
  });

  it("single-flights 401 like apiGet", async () => {
    const assign = mockRedirect();
    await expect(apiPatch("/expired-patch", { a: 1 })).rejects.toMatchObject({ status: 401 });
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("throws 422 via toApiError on invalid layout", async () => {
    mockRedirect();
    await expect(apiPatch("/invalid-patch", { bad: true })).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
    });
  });
});

describe("checkSession", () => {
  it("resolves true when GET /me succeeds through the session cookie", async () => {
    await expect(checkSession()).resolves.toBe(true);
    expect(meCalls).toBe(1);
    expect(seenAuthHeaders).toEqual([null]);
  });

  it("resolves false and redirects to /login/ on 401", async () => {
    server.use(
      http.get("/api/me", () =>
        HttpResponse.json({ code: "UNAUTHORIZED" }, { status: 401 }),
      ),
    );
    const assign = mockRedirect();

    await expect(checkSession()).resolves.toBe(false);
    expect(assign).toHaveBeenCalledWith("/login/");
  });

  // S9: an unbounded probe parked the dashboard placeholder forever whenever
  // `/me` never answered. The bound is a fake-timer contract, so the test
  // advances time itself and never waits on the wall clock.
  it("bounds the probe: a hung /me resolves false once the bound elapses", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort);
      });
    });
    try {
      let settled: boolean | undefined;
      const probe = checkSession().then((value) => {
        settled = value;
        return value;
      });

      // Just under the shortest sane bound the probe is still pending, and it
      // asked for exactly one `GET /me` — no retry storm while it waits.
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Crossing the bound aborts the hung request and settles the probe as a
      // failure, so the gate can render instead of holding the placeholder.
      await vi.advanceTimersByTimeAsync(5_002);
      await expect(probe).resolves.toBe(false);

      expect(fetchSpy).toHaveBeenCalledWith("/api/me", expect.objectContaining({ method: "GET" }));
      const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit | undefined;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the probe bound inside the sane 5-10 s window", async () => {
    const mod = (await import("./client")) as unknown as {
      SESSION_PROBE_TIMEOUT_MS?: number;
    };
    expect(mod.SESSION_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    expect(mod.SESSION_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("bounds each probe independently: a later probe still succeeds after a timeout", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort);
      });
    });
    try {
      const timedOut = checkSession();
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(timedOut).resolves.toBe(false);
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
    }

    // A module-level controller would leave every later probe aborted forever.
    await expect(checkSession()).resolves.toBe(true);
    expect(meCalls).toBe(1);
  });
});

describe("logout revocation", () => {
  it("posts to /logout with no Authorization header before navigating", async () => {
    const assign = mockRedirect();
    const result = await logout();
    expect(result).toEqual({ revoked: true });
    expect(logoutCalls).toBe(1);
    expect(seenLogoutAuth).toEqual([null]);
    expect(assign).toHaveBeenCalledWith("/login/");
  });

  it("still navigates when revocation fails", async () => {
    server.use(http.post("/api/logout", () => HttpResponse.error()));
    const assign = mockRedirect();
    const result = await logout();
    expect(result).toEqual({ revoked: false });
    expect(assign).toHaveBeenCalledWith("/login/");
  });

  it("bounds the revoke wait and still navigates", async () => {
    vi.useFakeTimers();
    const assign = mockRedirect();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort);
      });
    });
    try {
      const pending = logout();
      await vi.advanceTimersByTimeAsync(LOGOUT_TIMEOUT_MS + 1);
      await expect(pending).resolves.toEqual({ revoked: false });
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/logout",
        expect.objectContaining({ method: "POST" }),
      );
      const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit | undefined;
      const headers = new Headers(init?.headers);
      expect(headers.has("Authorization")).toBe(false);
      expect(assign).toHaveBeenCalledWith("/login/");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("toApiError envelope parsing", () => {
  it("reads flat { code, message } envelopes", async () => {
    const err = await toApiError(
      new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "Session expired" }), {
        status: 401,
      }),
    );
    expect(err).toMatchObject({ status: 401, code: "UNAUTHORIZED", message: "Session expired" });
  });

  it("reads nested { error: { code, message } } envelopes", async () => {
    const err = await toApiError(
      new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }), {
        status: 404,
      }),
    );
    expect(err).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("falls back to status-derived defaults for non-JSON bodies", async () => {
    const err = await toApiError(new Response("boom", { status: 500 }));
    expect(err).toMatchObject({ status: 500, code: "REQUEST_FAILED" });
  });
});

describe("serverMessage gate (F11.1)", () => {
  it("returns the server's Spanish message for VALIDATION_ERROR", () => {
    const err = new ApiError(422, "VALIDATION_ERROR", "el precio debe ser menor a 1000000000");
    expect(serverMessage(err, "fallback")).toBe("el precio debe ser menor a 1000000000");
  });

  it("returns the server's Spanish message for CONFLICT", () => {
    const err = new ApiError(409, "CONFLICT", "ya está pagada este ciclo");
    expect(serverMessage(err, "fallback")).toBe("ya está pagada este ciclo");
  });

  it.each(["NOT_FOUND", "INTERNAL_ERROR", "UNAUTHORIZED", "REQUEST_FAILED"])(
    "falls back for the non-Spanish code %s",
    (code) => {
      const err = new ApiError(500, code, "English server message");
      expect(serverMessage(err, "fallback")).toBe("fallback");
    },
  );

  it("falls back for a plain Error", () => {
    expect(serverMessage(new Error("boom"), "fallback")).toBe("fallback");
  });

  it("falls back when a gated ApiError carries an empty message", () => {
    const err = new ApiError(422, "VALIDATION_ERROR", "");
    expect(serverMessage(err, "fallback")).toBe("fallback");
  });
});

describe("apiBaseUrl same-origin gate (S3c)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["/api", "/v1/api"])("honours the root-relative path %s", (base) => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", base);
    expect(apiBaseUrl()).toBe(base);
  });

  it("falls back to /api when unset", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    expect(apiBaseUrl()).toBe("/api");
  });

  it.each([
    "https://api.example.com/v1",
    "http://test.local/api",
    "http://192.168.50.120:3000/api",
  ])("falls back to /api for the absolute URL %s", (value) => {
    // CSP `connect-src 'self'` plus the same-origin CSRF policy mean an
    // absolute base can only produce requests the browser blocks.
    vi.stubEnv("NEXT_PUBLIC_API_URL", value);
    expect(apiBaseUrl()).toBe("/api");
  });

  // Fixture, not a navigation target: apiBaseUrl() must reject `javascript:`
  // values instead of letting them reach a fetch/redirect.
  // eslint-disable-next-line no-script-url
  it.each(["//evil.example/api", "api", "javascript:alert(1)", "/"])(
    "falls back to /api for the non-root-relative value %s",
    (value) => {
      vi.stubEnv("NEXT_PUBLIC_API_URL", value);
      expect(apiBaseUrl()).toBe("/api");
    },
  );

  it("strips a trailing slash so request paths stay single-slashed", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "/api/");
    expect(apiBaseUrl()).toBe("/api");
  });

  it("keeps a multi-segment relative prefix while trimming its trailing slash", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "/v1/api/");
    expect(apiBaseUrl()).toBe("/v1/api");
  });

  it("rejects an absolute same-origin URL: S3c only allows relative bases", () => {
    // Even a same-origin absolute URL is out of contract: the shipped configs
    // use a relative prefix and CSP `connect-src 'self'` expects one.
    vi.stubEnv("NEXT_PUBLIC_API_URL", `${window.location.origin}/api`);
    expect(apiBaseUrl()).toBe("/api");
  });

  // S12 / review finding L1: a value that starts with `/` can still leave the
  // origin once the WHATWG parser normalizes it. For special schemes a
  // backslash is a path separator (`/\evil.com` parses as `//evil.com`), tab,
  // CR and LF are stripped outright (`/<TAB>/evil.com` also parses as
  // `//evil.com`), and a dot-segment path can serialize as a `//host`
  // pathname. A query or fragment would swallow the request path. Every shape
  // below must fall back to the same-origin `/api` prefix.
  it.each([
    String.raw`/\evil.com`,
    String.raw`/\\evil.com`,
    String.raw`/\api\..\..\evil.com`,
    "/\t/evil.com",
    "/\n/evil.com",
    "/\r/evil.com",
    "/\t\n\r/evil.com",
    "/\u0001/evil.com",
    "/\u007f/evil.com",
    "/\u0085/evil.com",
    "/ /evil.com",
    "/api/../..//evil.com",
    "/..//evil.com",
    "/api?next=//evil.com",
    "/api#//evil.com",
  ])("falls back to /api for the parser-normalized value %j (S12)", (value) => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", value);
    expect(apiBaseUrl()).toBe("/api");
    // The fallback itself must never become a protocol-relative prefix.
    expect(apiBaseUrl().startsWith("//")).toBe(false);
  });

  it("resolves the request against the document origin, not the rejected value", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com/v1");
    server.use(
      http.get(`${window.location.origin}/api/origin-check`, () =>
        HttpResponse.json({ ok: true }),
      ),
    );

    await expect(apiGet<{ ok: boolean }>("/origin-check")).resolves.toEqual({ ok: true });
  });
});
