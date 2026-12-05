import { render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import HomePage from "./page";
import { resetAuthRedirectForTests, setLoginNavigator } from "@/lib/api/client";

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
}));

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

// S5: the root redirect now asks the server whether the `pd_session` cookie
// resolves to a live session; localStorage is never consulted.
const server = setupServer(
  http.get("http://test.local/api/me", () =>
    HttpResponse.json({ id: "u1", email: "you@example.com", display_name: "You" }),
  ),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  replace.mockClear();
  resetAuthRedirectForTests();
  localStorage.clear();
});
afterAll(() => server.close());

describe("root redirect page", () => {
  it("shows Spanish loading copy and routes to login without a session cookie", async () => {
    setLoginNavigator(vi.fn());
    server.use(
      http.get("http://test.local/api/me", () =>
        HttpResponse.json({ code: "UNAUTHORIZED" }, { status: 401 }),
      ),
    );

    render(<HomePage />);

    expect(screen.getByText("Cargando…")).toBeInTheDocument();
    // S3(f): the root route is a neutral placeholder until the probe answers —
    // it must not paint any dashboard chrome it would then have to tear down.
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(document.querySelector("#app-sidebar")).toBeNull();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login/"));
  });

  it("routes to the dashboard when the session cookie is valid", async () => {
    setLoginNavigator(vi.fn());

    render(<HomePage />);

    expect(screen.getByText("Cargando…")).toBeInTheDocument();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/"));
  });

  it("does not route to the dashboard from a legacy localStorage token", async () => {
    setLoginNavigator(vi.fn());
    localStorage.setItem("dashboard-token", "tok-123");
    server.use(
      http.get("http://test.local/api/me", () =>
        HttpResponse.json({ code: "UNAUTHORIZED" }, { status: 401 }),
      ),
    );

    render(<HomePage />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login/"));
    expect(replace).not.toHaveBeenCalledWith("/dashboard/");
  });
});
