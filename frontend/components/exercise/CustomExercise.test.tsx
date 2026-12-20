import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ExerciseCatalogWire } from "@/lib/api/exercise";

vi.mock("@/lib/exercise/exercise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/exercise/exercise")>();
  return { ...actual, todayInBogota: () => "2026-12-19" };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/biblioteca/",
}));

import LibraryScreen from "./LibraryScreen";

function datasetExercise(overrides: Partial<ExerciseCatalogWire> = {}): ExerciseCatalogWire {
  return {
    id: "ex-bench",
    name: "Barbell Bench Press",
    force: "push",
    level: "beginner",
    mechanic: "compound",
    equipment: ["barbell"],
    primary_muscles: ["chest"],
    secondary_muscles: ["triceps"],
    instructions: ["Lie on the bench", "Press"],
    category: "strength",
    images: [],
    source: "free-exercise-db",
    name_es: "Press de banca con barra",
    instructions_es: ["Acostate en el banco"],
    active: true,
    user_id: null,
    home_only: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function customExercise(overrides: Partial<ExerciseCatalogWire> = {}): ExerciseCatalogWire {
  return datasetExercise({
    id: "custom-press",
    name: "Band Chest Press",
    force: "push",
    level: "intermediate",
    mechanic: "compound",
    equipment: ["bands"],
    primary_muscles: ["chest"],
    secondary_muscles: ["shoulders"],
    instructions: ["Press the band"],
    category: "strength",
    images: [],
    source: "custom",
    name_es: "Press con banda",
    instructions_es: ["Empujá la banda"],
    active: true,
    user_id: "u1",
    home_only: true,
    ...overrides,
  });
}

let catalog: ExerciseCatalogWire[] = [];
let activeOnly: ExerciseCatalogWire[] = [];
let catalogRequests: URLSearchParams[] = [];
let createRequests: Record<string, unknown>[] = [];
let patchRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let deleteRequests: string[] = [];
let createError: { code: string; message: string } | null = null;
let patchError: { code: string; message: string } | null = null;
let catalogRewrite: ((url: URL) => ExerciseCatalogWire[]) | null = null;

const server = setupServer(
  http.get("http://test.local/api/exercise/catalog", ({ request }) => {
    const url = new URL(request.url);
    catalogRequests.push(url.searchParams);
    if (catalogRewrite) return HttpResponse.json(catalogRewrite(url));
    const includeInactive = url.searchParams.get("include_inactive") === "true";
    return HttpResponse.json(includeInactive ? catalog : activeOnly);
  }),
  http.post("http://test.local/api/exercise/catalog", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    createRequests.push(body);
    if (createError) return HttpResponse.json(createError, { status: 422 });
    const created = customExercise({
      id: "custom-new",
      name: String(body.name),
      name_es: (body.name_es as string | null) ?? null,
      force: (body.force as string | null) ?? null,
      level: (body.level as string | null) ?? null,
      mechanic: (body.mechanic as string | null) ?? null,
      equipment: (body.equipment as string[]) ?? [],
      primary_muscles: (body.primary_muscles as string[]) ?? [],
      secondary_muscles: (body.secondary_muscles as string[]) ?? [],
      instructions: (body.instructions as string[]) ?? [],
      instructions_es: (body.instructions_es as string[] | null) ?? null,
      category: (body.category as string | null) ?? null,
      images: (body.images as string[]) ?? [],
      active: body.active !== false,
    });
    catalog = [...catalog, created];
    activeOnly = [...activeOnly, created];
    return HttpResponse.json(created, { status: 201 });
  }),
  http.patch("http://test.local/api/exercise/catalog/:id", async ({ params, request }) => {
    const id = params.id as string;
    const body = (await request.json()) as Record<string, unknown>;
    patchRequests.push({ id, body });
    if (patchError) return HttpResponse.json(patchError, { status: 422 });
    const current = catalog.find((entry) => entry.id === id);
    if (!current) {
      return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    }
    const updated: ExerciseCatalogWire = {
      ...current,
      name: (body.name as string | undefined) ?? current.name,
      force: body.force === undefined ? current.force : (body.force as string | null),
      level: body.level === undefined ? current.level : (body.level as string | null),
      mechanic:
        body.mechanic === undefined ? current.mechanic : (body.mechanic as string | null),
      equipment: (body.equipment as string[] | undefined) ?? current.equipment,
      primary_muscles:
        (body.primary_muscles as string[] | undefined) ?? current.primary_muscles,
      secondary_muscles:
        (body.secondary_muscles as string[] | undefined) ?? current.secondary_muscles,
      instructions:
        (body.instructions as string[] | undefined) ?? current.instructions,
      category:
        body.category === undefined ? current.category : (body.category as string | null),
      images: (body.images as string[] | undefined) ?? current.images,
      name_es: body.name_es === undefined ? current.name_es : (body.name_es as string | null),
      instructions_es:
        body.instructions_es === undefined
          ? current.instructions_es
          : (body.instructions_es as string[] | null),
      active: (body.active as boolean | undefined) ?? current.active,
    };
    catalog = catalog.map((entry) => (entry.id === id ? updated : entry));
    activeOnly = activeOnly.map((entry) => (entry.id === id ? updated : entry));
    return HttpResponse.json(updated);
  }),
  http.delete("http://test.local/api/exercise/catalog/:id", ({ params }) => {
    const id = params.id as string;
    deleteRequests.push(id);
    catalog = catalog.filter((entry) => entry.id !== id);
    activeOnly = activeOnly.filter((entry) => entry.id !== id);
    return new HttpResponse(null, { status: 204 });
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  catalog = [datasetExercise(), customExercise()];
  activeOnly = [...catalog];
  catalogRequests = [];
  createRequests = [];
  patchRequests = [];
  deleteRequests = [];
  createError = null;
  patchError = null;
  catalogRewrite = null;
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <LibraryScreen />
    </SWRConfig>,
  );
}

function openDetail(name: string): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: `Ver detalle de ${name}` }));
  return screen.getByRole("dialog", { name });
}

function lastCatalogParams(): URLSearchParams {
  const params = catalogRequests[catalogRequests.length - 1];
  if (!params) throw new Error("catalog request missing");
  return params;
}

describe("Custom exercise creation", () => {
  it("validates required name and submits the full POST /catalog body", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");

    fireEvent.click(screen.getByRole("button", { name: "Nuevo ejercicio" }));
    const dialog = screen.getByRole("dialog", { name: "Nuevo ejercicio personalizado" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar ejercicio" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Escribí un nombre para el ejercicio.",
    );
    expect(createRequests).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Nombre (obligatorio)"), {
      target: { value: "Band Floor Press" },
    });
    fireEvent.change(within(dialog).getByLabelText("Nombre en español (opcional)"), {
      target: { value: "Press con banda" },
    });
    fireEvent.change(within(dialog).getByLabelText("Patrón de movimiento"), {
      target: { value: "push" },
    });
    fireEvent.change(within(dialog).getByLabelText("Nivel"), {
      target: { value: "intermediate" },
    });
    fireEvent.change(within(dialog).getByLabelText("Mecánica"), {
      target: { value: "compound" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Bandas elásticas" }));
    fireEvent.click(
      within(within(dialog).getByRole("group", { name: "Músculos principales" })).getByRole(
        "button",
        { name: "Pecho" },
      ),
    );
    fireEvent.click(
      within(within(dialog).getByRole("group", { name: "Músculos secundarios" })).getByRole(
        "button",
        { name: "Hombros" },
      ),
    );
    fireEvent.change(within(dialog).getByLabelText("Instrucciones (una por línea)"), {
      target: { value: "Paso uno\nPaso dos" },
    });
    fireEvent.change(
      within(dialog).getByLabelText("Instrucciones en español (una por línea, opcional)"),
      { target: { value: "Paso ES" } },
    );
    fireEvent.change(within(dialog).getByLabelText("Categoría"), {
      target: { value: "strength" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar ejercicio" }));

    await waitFor(() => expect(createRequests).toHaveLength(1));
    expect(createRequests[0]).toEqual({
      name: "Band Floor Press",
      force: "push",
      level: "intermediate",
      mechanic: "compound",
      equipment: ["bands"],
      primary_muscles: ["chest"],
      secondary_muscles: ["shoulders"],
      instructions: ["Paso uno", "Paso dos"],
      category: "strength",
      images: [],
      name_es: "Press con banda",
      instructions_es: ["Paso ES"],
      active: true,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent("Ejercicio creado.");
    expect(await screen.findByText("Band Floor Press")).toBeInTheDocument();
  });

  it("surfaces backend validation messages and keeps the form open", async () => {
    createError = {
      code: "VALIDATION_ERROR",
      message: "category debe tener como máximo 64 caracteres",
    };
    renderScreen();
    await screen.findByText("Press de banca con barra");
    fireEvent.click(screen.getByRole("button", { name: "Nuevo ejercicio" }));
    const dialog = screen.getByRole("dialog", { name: "Nuevo ejercicio personalizado" });
    fireEvent.change(within(dialog).getByLabelText("Nombre (obligatorio)"), {
      target: { value: "Nuevo" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar ejercicio" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "category debe tener como máximo 64 caracteres",
    );
    expect(screen.getByRole("dialog", { name: "Nuevo ejercicio personalizado" })).toBeInTheDocument();
  });
});

describe("Custom exercise editing and translations", () => {
  it("edits dataset translations and active flag via PATCH with only allowed fields", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const detail = openDetail("Press de banca con barra");
    expect(within(detail).queryByRole("button", { name: "Eliminar ejercicio" })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "Editar ejercicio" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Editar traducciones del ejercicio",
    });
    expect(within(dialog).queryByLabelText("Nombre (obligatorio)")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Nombre en español (opcional)"), {
      target: { value: "Press banca actualizado" },
    });
    fireEvent.change(
      within(dialog).getByLabelText("Instrucciones en español (una por línea, opcional)"),
      { target: { value: "Acostate\nEmpujá" } },
    );
    fireEvent.click(within(dialog).getByRole("switch", { name: "Activo" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar ejercicio" }));

    await waitFor(() => expect(patchRequests).toHaveLength(1));
    expect(patchRequests[0]).toEqual({
      id: "ex-bench",
      body: {
        name_es: "Press banca actualizado",
        instructions_es: ["Acostate", "Empujá"],
        active: false,
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent("Ejercicio actualizado.");
  });

  it("edits full custom exercise fields via PATCH", async () => {
    renderScreen();
    await screen.findByText("Press con banda");
    const detail = openDetail("Press con banda");
    expect(within(detail).getByRole("button", { name: "Eliminar ejercicio" })).toBeInTheDocument();
    fireEvent.click(within(detail).getByRole("button", { name: "Editar ejercicio" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Editar ejercicio personalizado",
    });
    fireEvent.change(within(dialog).getByLabelText("Nombre (obligatorio)"), {
      target: { value: "Band Press V2" },
    });
    fireEvent.change(within(dialog).getByLabelText("Patrón de movimiento"), {
      target: { value: "pull" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Bandas elásticas" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Mancuernas" }));
    const primaryGroup = within(dialog).getByRole("group", { name: "Músculos principales" });
    fireEvent.click(within(primaryGroup).getByRole("button", { name: "Pecho" }));
    fireEvent.click(within(primaryGroup).getByRole("button", { name: "Hombros" }));
    const secondaryGroup = within(dialog).getByRole("group", { name: "Músculos secundarios" });
    fireEvent.click(within(secondaryGroup).getByRole("button", { name: "Hombros" }));
    fireEvent.click(within(secondaryGroup).getByRole("button", { name: "Pecho" }));
    fireEvent.change(within(dialog).getByLabelText("Categoría"), {
      target: { value: "cardio" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar ejercicio" }));

    await waitFor(() => expect(patchRequests).toHaveLength(1));
    expect(patchRequests[0]).toEqual({
      id: "custom-press",
      body: {
        name: "Band Press V2",
        force: "pull",
        level: "intermediate",
        mechanic: "compound",
        equipment: ["dumbbell"],
        primary_muscles: ["shoulders"],
        secondary_muscles: ["chest"],
        instructions: ["Press the band"],
        category: "cardio",
        images: [],
        name_es: "Press con banda",
        instructions_es: ["Empujá la banda"],
        active: true,
      },
    });
  });

  it("toggles active from the detail modal and surfaces PATCH errors", async () => {
    renderScreen();
    await screen.findByText("Press con banda");
    const detail = openDetail("Press con banda");
    fireEvent.click(within(detail).getByRole("button", { name: "Desactivar ejercicio" }));
    await waitFor(() => expect(patchRequests).toHaveLength(1));
    expect(patchRequests[0]).toEqual({ id: "custom-press", body: { active: false } });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Estado del ejercicio actualizado.",
    );
    const updated = screen.getByRole("dialog", { name: "Press con banda" });
    expect(within(updated).getByText("Inactivo")).toBeInTheDocument();
    fireEvent.click(within(updated).getByRole("button", { name: "Activar ejercicio" }));
    await waitFor(() => expect(patchRequests).toHaveLength(2));
    expect(patchRequests[1]).toEqual({ id: "custom-press", body: { active: true } });

    patchError = { code: "VALIDATION_ERROR", message: "name_es inválido" };
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Press con banda" })).getByRole("button", {
        name: "Desactivar ejercicio",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("name_es inválido");
  });
});

describe("Inactive catalog filter and custom delete", () => {
  it("sends include_inactive=true and renders inactive rows with badge", async () => {
    const inactive = customExercise({
      id: "custom-old",
      name: "Old Band Row",
      name_es: "Remo viejo con banda",
      active: false,
    });
    activeOnly = [datasetExercise()];
    catalog = [datasetExercise(), inactive];
    renderScreen();
    await screen.findByText("Press de banca con barra");
    expect(screen.queryByText("Remo viejo con banda")).toBeNull();
    expect(lastCatalogParams().get("include_inactive")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar inactivos" }));
    await waitFor(() => expect(lastCatalogParams().get("include_inactive")).toBe("true"));
    const inactiveRow = await screen.findByText("Remo viejo con banda");
    const card = inactiveRow.closest("article");
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText("Inactivo")).toBeInTheDocument();
    expect(
      within(screen.getByRole("group", { name: "Filtros activos" })).getByText(
        "Incluye inactivos",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar inactivos" }));
    await waitFor(() => expect(lastCatalogParams().get("include_inactive")).toBeNull());
    await waitFor(() => expect(screen.queryByText("Remo viejo con banda")).toBeNull());
  });

  it("requires explicit confirmation and DELETEs a custom exercise", async () => {
    renderScreen();
    await screen.findByText("Press con banda");
    const detail = openDetail("Press con banda");
    fireEvent.click(within(detail).getByRole("button", { name: "Eliminar ejercicio" }));
    expect(deleteRequests).toHaveLength(0);
    const confirm = within(detail).getByRole("group", {
      name: "¿Eliminar este ejercicio personalizado?",
    });
    expect(confirm).toHaveTextContent("Se eliminará del catálogo.");
    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));
    await waitFor(() => expect(deleteRequests).toEqual(["custom-press"]));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent("Ejercicio eliminado.");
    await waitFor(() => expect(screen.queryByText("Press con banda")).toBeNull());
  });
});
