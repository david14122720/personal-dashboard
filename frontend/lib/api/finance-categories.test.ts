import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { SWRConfig } from "swr";
import { HISTORY_CATEGORIES_KEY } from "./keys";
import {
  createCategory,
  deleteCategory,
  fetchCategories,
  fetchHistoryCategories,
  useHistoryCategories,
} from "./finance";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

const seen: { method: string; path: string; body: unknown }[] = [];
const getUrls: string[] = [];

const activeCategory = { id: "c1", kind: "finance", name: "Mercado", color: null, icon: null, is_archived: false };
const archivedCategory = { id: "c2", kind: "finance", name: "Comida vieja", color: null, icon: null, is_archived: true };

const server = setupServer(
  http.get("http://test.local/api/categories", ({ request }) => {
    getUrls.push(request.url);
    const includeArchived = new URL(request.url).searchParams.get("include_archived") === "true";
    return HttpResponse.json(includeArchived ? [activeCategory, archivedCategory] : [activeCategory]);
  }),
  http.post("http://test.local/api/categories", async ({ request }) => {
    seen.push({ method: "POST", path: "/categories", body: await request.json() });
    return HttpResponse.json(
      { id: "c1", kind: "finance", name: "Mercado", color: null, icon: null, is_archived: false },
      { status: 201 },
    );
  }),
  http.delete("http://test.local/api/categories/:id", ({ params }) => {
    seen.push({ method: "DELETE", path: `/categories/${params.id}`, body: null });
    return new HttpResponse(null, { status: 204 });
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  seen.length = 0;
  getUrls.length = 0;
});
afterAll(() => server.close());

describe("category create/delete", () => {
  it("createCategory posts the finance kind with the trimmed name", async () => {
    const created = await createCategory("Mercado");
    expect(created).toMatchObject({ id: "c1", kind: "finance", name: "Mercado" });
    expect(seen).toEqual([
      { method: "POST", path: "/categories", body: { name: "Mercado", kind: "finance" } },
    ]);
  });

  it("deleteCategory deletes the category by id", async () => {
    await deleteCategory("c1");
    expect(seen).toEqual([{ method: "DELETE", path: "/categories/c1", body: null }]);
  });

  it("fetchCategories keeps the active-only default (no include_archived)", async () => {
    const rows = await fetchCategories();
    expect(rows.map((row) => row.id)).toEqual(["c1"]);
    expect(new URL(getUrls[0]).searchParams.has("include_archived")).toBe(false);
  });

  it("fetchHistoryCategories asks for include_archived=true and returns archived rows", async () => {
    const rows = await fetchHistoryCategories();
    expect(rows.map((row) => row.id)).toEqual(["c1", "c2"]);
    expect(rows[1].is_archived).toBe(true);
    const url = new URL(getUrls[0]);
    expect(url.searchParams.get("shape")).toBe("brief");
    expect(url.searchParams.get("include_archived")).toBe("true");
  });

  it("useHistoryCategories uses its own SWR key and reads archived rows", async () => {
    const cache = new Map();
    const { result } = renderHook(() => useHistoryCategories(), {
      wrapper: ({ children }) =>
        h(
          SWRConfig,
          { value: { provider: () => cache, dedupingInterval: 0 } },
          children,
        ),
    });
    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(result.current.data?.[1]?.name).toBe("Comida vieja");
    expect([...cache.keys()]).toContain(HISTORY_CATEGORIES_KEY);
    expect([...cache.keys()]).not.toContain("finance/categories");
  });
});
