import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { disableMfa, enableMfa, getMfaStatus, setupMfa } from "./mfa";
import { resetAuthRedirectForTests } from "./client";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

const seenSetupBodies: unknown[] = [];
const seenEnableBodies: unknown[] = [];
const seenDisableBodies: unknown[] = [];
let setupFailure: "not-configured" | "conflict" | null = null;

const server = setupServer(
  http.get("http://test.local/api/mfa/status", () => HttpResponse.json({ enabled: false })),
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
    seenEnableBodies.push(await request.json());
    return HttpResponse.json({ recovery_codes: ["AAAA-1111", "BBBB-2222"] });
  }),
  http.post("http://test.local/api/mfa/disable", async ({ request }) => {
    seenDisableBodies.push(await request.json());
    return HttpResponse.json({ disabled: true });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  seenSetupBodies.length = 0;
  seenEnableBodies.length = 0;
  seenDisableBodies.length = 0;
  setupFailure = null;
  resetAuthRedirectForTests();
});
afterAll(() => server.close());

describe("mfa api", () => {
  it("reads the MFA status from /mfa/status", async () => {
    await expect(getMfaStatus()).resolves.toEqual({ enabled: false });
  });

  it("starts setup and returns the secret plus otpauth URI", async () => {
    const result = await setupMfa();
    expect(result.secret).toBe("JBSWY3DPEHPK3PXP");
    expect(result.otpauth_uri).toContain("otpauth://totp/");
    expect(seenSetupBodies).toEqual([{}]);
  });

  it("surfaces 503 MFA_NOT_CONFIGURED as an ApiError", async () => {
    setupFailure = "not-configured";
    await expect(setupMfa()).rejects.toMatchObject({
      status: 503,
      code: "MFA_NOT_CONFIGURED",
    });
  });

  it("surfaces 409 when setup is already enabled", async () => {
    setupFailure = "conflict";
    await expect(setupMfa()).rejects.toMatchObject({ status: 409 });
  });

  it("enables MFA with the 6-digit code and returns recovery codes", async () => {
    const result = await enableMfa("123456");
    expect(result).toEqual({ recovery_codes: ["AAAA-1111", "BBBB-2222"] });
    expect(seenEnableBodies).toEqual([{ code: "123456" }]);
  });

  it("disables MFA with password and current code", async () => {
    const result = await disableMfa("secret", "654321");
    expect(result).toEqual({ disabled: true });
    expect(seenDisableBodies).toEqual([{ password: "secret", code: "654321" }]);
  });
});
