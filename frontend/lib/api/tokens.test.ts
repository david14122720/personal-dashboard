import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { createToken, listTokens, revokeAllTokens, revokeToken } from "./tokens";
import { resetAuthRedirectForTests } from "./client";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

const seenBodies: unknown[] = [];
const seenDeletes: string[] = [];
let revokeAllCalls = 0;
let revokeAllFailure: number | null = null;

const server = setupServer(
  http.get("http://test.local/api/tokens", () => {
    return HttpResponse.json([
      {
        id: "11111111-1111-1111-1111-111111111111",
        name: "cli",
        prefix: "pd_Ab12Cd",
        scopes: ["read", "write"],
        expires_at: "2026-10-18T00:00:00Z",
        last_used_at: null,
        revoked_at: null,
        created_at: "2026-09-18T00:00:00Z",
      },
    ]);
  }),
  http.post("http://test.local/api/tokens", async ({ request }) => {
    const body = await request.json();
    seenBodies.push(body);
    const { name, expires_in_days, scopes } = body as {
      name: string;
      expires_in_days?: number;
      scopes?: string[];
    };
    if (name === "duplicado") {
      return HttpResponse.json(
        { code: "CONFLICT", message: "a token with this name already exists" },
        { status: 409 },
      );
    }
    return HttpResponse.json(
      {
        id: "22222222-2222-2222-2222-222222222222",
        name,
        token: "pd_rawSecretOnlyOnce",
        prefix: "pd_rawSec",
        scopes: scopes ?? ["read", "write"],
        expires_at: expires_in_days ? "2026-10-18T00:00:00Z" : null,
      },
      { status: 201 },
    );
  }),
  http.delete("http://test.local/api/tokens/:id", ({ params }) => {
    seenDeletes.push(params.id as string);
    return HttpResponse.json({
      id: params.id,
      name: "cli",
      prefix: "pd_Ab12Cd",
      scopes: [],
      expires_at: null,
      last_used_at: null,
      revoked_at: "2026-09-18T00:00:00Z",
      created_at: "2026-09-18T00:00:00Z",
    });
  }),
  http.delete("http://test.local/api/tokens", () => {
    revokeAllCalls += 1;
    if (revokeAllFailure !== null) {
      return HttpResponse.json(
        { code: "INTERNAL", message: "boom" },
        { status: revokeAllFailure },
      );
    }
    // Idempotent: the first call closes 2, the second closes none.
    return HttpResponse.json({ revoked: revokeAllCalls === 1 ? 2 : 0 });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  seenBodies.length = 0;
  seenDeletes.length = 0;
  revokeAllCalls = 0;
  revokeAllFailure = null;
  resetAuthRedirectForTests();
});
afterAll(() => server.close());

describe("tokens api", () => {
  it("lists tokens with metadata but no raw secret", async () => {
    const tokens = await listTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ name: "cli", prefix: "pd_Ab12Cd" });
    expect(tokens[0].scopes).toEqual(["read", "write"]);
    expect(tokens[0]).not.toHaveProperty("token");
  });

  it("creates a token with expiry and returns the raw secret once", async () => {
    const created = await createToken("cli", 30);
    expect(created.token).toBe("pd_rawSecretOnlyOnce");
    expect(created.prefix).toBe("pd_rawSec");
    expect(seenBodies).toEqual([{ name: "cli", expires_in_days: 30 }]);
  });

  it("omits expires_in_days when the token never expires", async () => {
    const created = await createToken("permanente");
    expect(created.expires_at).toBeNull();
    expect(seenBodies).toEqual([{ name: "permanente" }]);
    expect(seenBodies[0]).not.toHaveProperty("expires_in_days");
  });

  it("sends the requested scopes when provided", async () => {
    const created = await createToken("lectura", 30, ["read"]);
    expect(created.scopes).toEqual(["read"]);
    expect(seenBodies).toEqual([
      { name: "lectura", expires_in_days: 30, scopes: ["read"] },
    ]);
  });

  it("surfaces duplicate names as a 409 ApiError", async () => {
    await expect(createToken("duplicado")).rejects.toMatchObject({ status: 409 });
  });

  it("revokes a token by id", async () => {
    await revokeToken("11111111-1111-1111-1111-111111111111");
    expect(seenDeletes).toEqual(["11111111-1111-1111-1111-111111111111"]);
  });

  it("revokes every token and reports the count", async () => {
    await expect(revokeAllTokens()).resolves.toEqual({ revoked: 2 });
    // F-13: revoke-all targets the collection path, not an id, and stays
    // idempotent on the server.
    expect(seenDeletes).toHaveLength(0);
    await expect(revokeAllTokens()).resolves.toEqual({ revoked: 0 });
  });

  it("surfaces a failed revoke-all as an ApiError", async () => {
    revokeAllFailure = 500;
    await expect(revokeAllTokens()).rejects.toMatchObject({
      status: 500,
      code: "INTERNAL",
    });
  });
});
