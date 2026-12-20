import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseCatalogWire,
  ExerciseMediaWire,
  ExerciseWorkoutWire,
} from "@/lib/api/exercise";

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

const bench: ExerciseCatalogWire = {
  id: "ex-bench",
  name: "Barbell Bench Press",
  force: "push",
  level: "beginner",
  mechanic: "compound",
  equipment: ["barbell"],
  primary_muscles: ["chest"],
  secondary_muscles: ["triceps", "shoulders"],
  instructions: ["Lie on the bench", "Press the bar"],
  category: "strength",
  images: ["https://cdn.example.test/bench.jpg"],
  source: "free-exercise-db",
  name_es: "Press de banca con barra",
  instructions_es: ["Acostate en el banco", "Empujá la barra"],
  active: true,
  user_id: null,
  home_only: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const band: ExerciseCatalogWire = {
  id: "ex-band",
  name: "Band Pull Apart",
  force: "pull",
  level: "intermediate",
  mechanic: "isolation",
  equipment: ["bands"],
  primary_muscles: ["shoulders"],
  secondary_muscles: [],
  instructions: ["Pull the band apart"],
  category: "strength",
  images: [],
  source: "free-exercise-db",
  name_es: null,
  instructions_es: null,
  active: true,
  user_id: null,
  home_only: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

let failCatalog = false;
let emptyCatalog = false;
let catalogGate: Promise<void> | null = null;
let postError: { code: string; message: string } | null = null;
let firstPostConflict = false;
let postCount = 0;
const catalogRequests: URLSearchParams[] = [];
const postBodies: Record<string, unknown>[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/catalog", async ({ request }) => {
    const url = new URL(request.url);
    catalogRequests.push(url.searchParams);
    if (catalogGate) await catalogGate;
    if (failCatalog) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    if (emptyCatalog) return HttpResponse.json([]);
    if ((url.searchParams.get("q") ?? "").trim().toLowerCase() === "zzz") {
      return HttpResponse.json([]);
    }
    return HttpResponse.json([bench, band]);
  }),
  http.post("http://test.local/api/exercise/workouts", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    postBodies.push(body);
    postCount += 1;
    if (postError) {
      return HttpResponse.json(postError, { status: 422 });
    }
    if (firstPostConflict && body.replace !== true) {
      return HttpResponse.json(
        {
          code: "CONFLICT",
          message: "ya existe una rutina para esa fecha; envía replace=true para reemplazarla",
        },
        { status: 409 },
      );
    }
    const created: ExerciseWorkoutWire & { warnings: string[] } = {
      id: "w-created",
      date: String(body.date),
      title: String(body.title),
      focus: (body.focus as string | null) ?? null,
      planned_minutes: (body.planned_minutes as number | null) ?? null,
      estimated_minutes: (body.estimated_minutes as number | null) ?? null,
      equipment: (body.equipment as string[]) ?? [],
      status: "planned",
      source: "manual",
      items: [],
      warnings: [],
    };
    return HttpResponse.json(created, { status: 201 });
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  failCatalog = false;
  emptyCatalog = false;
  catalogGate = null;
  postError = null;
  firstPostConflict = false;
  postCount = 0;
  catalogRequests.length = 0;
  postBodies.length = 0;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <LibraryScreen />
    </SWRConfig>,
  );
}

function lastCatalogParams(): URLSearchParams {
  const params = catalogRequests[catalogRequests.length - 1];
  if (!params) throw new Error("catalog request not found");
  return params;
}

describe("LibraryScreen catalog", () => {
  it("renders the catalog, Spanish fallback names, filters and subnav from GET /exercise/catalog", async () => {
    renderScreen();
    expect(await screen.findByText("Press de banca con barra")).toBeInTheDocument();

    expect(lastCatalogParams().get("limit")).toBe("100");
    expect(lastCatalogParams().get("q")).toBeNull();

    expect(screen.getByRole("heading", { level: 1, name: "Biblioteca" })).toBeInTheDocument();
    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Biblioteca" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getAllByText("2 ejercicios").length).toBeGreaterThanOrEqual(1);

    const benchCard = screen.getByRole("article", { name: "Press de banca con barra" });
    expect(within(benchCard).getByText("Barbell Bench Press")).toBeInTheDocument();
    expect(within(benchCard).getByText("Principiante")).toBeInTheDocument();
    expect(within(benchCard).getByText("Fuerza")).toBeInTheDocument();
    expect(within(benchCard).getByText("Pecho")).toBeInTheDocument();
    expect(within(benchCard).getByText("Barra")).toBeInTheDocument();
    expect(
      within(benchCard).getByRole("img", { name: "Imagen de Press de banca con barra" }),
    ).toHaveAttribute("src", "https://cdn.example.test/bench.jpg");
    expect(within(benchCard).queryByText("Apto para casa")).toBeNull();

    const bandCard = screen.getByRole("article", { name: "Band Pull Apart" });
    expect(within(bandCard).getByText("Intermedio")).toBeInTheDocument();
    expect(within(bandCard).getByText("Apto para casa")).toBeInTheDocument();
    expect(within(bandCard).getByText("Hombros")).toBeInTheDocument();
    expect(within(bandCard).getByText("Bandas elásticas")).toBeInTheDocument();
    expect(within(bandCard).queryByRole("img")).toBeNull();

    // Remote image failure falls back without breaking the card.
    fireEvent.error(
      within(benchCard).getByRole("img", { name: "Imagen de Press de banca con barra" }),
    );
    expect(within(benchCard).queryByRole("img")).toBeNull();
    expect(within(benchCard).getByText("Press de banca con barra")).toBeInTheDocument();
  });

  it("sends query params for search/filter selects and supports removable + clear filters", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");

    fireEvent.change(screen.getByLabelText("Buscar ejercicio"), {
      target: { value: "press" },
    });
    await waitFor(() => expect(lastCatalogParams().get("q")).toBe("press"));

    fireEvent.change(screen.getByLabelText("Músculo"), { target: { value: "chest" } });
    await waitFor(() => expect(lastCatalogParams().get("muscle")).toBe("chest"));

    fireEvent.change(screen.getByLabelText("Equipo"), { target: { value: "barbell" } });
    await waitFor(() => expect(lastCatalogParams().get("equipment")).toBe("barbell"));

    fireEvent.change(screen.getByLabelText("Nivel"), { target: { value: "beginner" } });
    await waitFor(() => expect(lastCatalogParams().get("level")).toBe("beginner"));

    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "strength" } });
    await waitFor(() => expect(lastCatalogParams().get("category")).toBe("strength"));

    expect(lastCatalogParams().get("limit")).toBe("100");
    expect(lastCatalogParams().get("home_only")).toBeNull();

    const activeFilters = screen.getByRole("group", { name: "Filtros activos" });
    expect(within(activeFilters).getByText("Buscar ejercicio: press")).toBeInTheDocument();
    expect(within(activeFilters).getByText("Músculo: Pecho")).toBeInTheDocument();
    expect(within(activeFilters).getByText("Equipo: Barra")).toBeInTheDocument();
    expect(within(activeFilters).getByText("Nivel: Principiante")).toBeInTheDocument();
    expect(within(activeFilters).getByText("Categoría: Fuerza")).toBeInTheDocument();

    fireEvent.click(
      within(activeFilters).getByRole("button", { name: "Quitar filtro: Músculo: Pecho" }),
    );
    await waitFor(() => expect(lastCatalogParams().get("muscle")).toBeNull());
    expect(screen.getByLabelText("Músculo")).toHaveValue("");

    fireEvent.click(within(activeFilters).getByRole("button", { name: "Limpiar filtros" }));
    await waitFor(() => {
      expect(lastCatalogParams().get("q")).toBeNull();
      expect(lastCatalogParams().get("equipment")).toBeNull();
      expect(lastCatalogParams().get("level")).toBeNull();
      expect(lastCatalogParams().get("category")).toBeNull();
    });
    expect(screen.queryByRole("group", { name: "Filtros activos" })).toBeNull();
    expect(screen.getByLabelText("Buscar ejercicio")).toHaveValue("");
  });

  it("toggles home_only with an accessible switch and query param", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const toggle = screen.getByRole("switch", { name: "Solo aptos para casa" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(lastCatalogParams().get("home_only")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(lastCatalogParams().get("home_only")).toBe("true"));

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(lastCatalogParams().get("home_only")).toBeNull());
  });

  it("distinguishes no-results from an empty catalog and clears filters", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");

    fireEvent.change(screen.getByLabelText("Buscar ejercicio"), {
      target: { value: "zzz" },
    });
    expect(await screen.findByText("Sin resultados")).toBeInTheDocument();
    expect(
      screen.getByText("Probá con otra búsqueda o quitá algunos filtros."),
    ).toBeInTheDocument();
    const activeFilters = screen.getByRole("group", { name: "Filtros activos" });
    fireEvent.click(within(activeFilters).getByRole("button", { name: "Limpiar filtros" }));
    expect(await screen.findByText("Press de banca con barra")).toBeInTheDocument();
  });

  it("renders the empty catalog state when the API returns no exercises and no filters are active", async () => {
    emptyCatalog = true;
    renderScreen();
    expect(await screen.findByText("El catálogo está vacío")).toBeInTheDocument();
    expect(
      screen.getByText("Todavía no hay ejercicios cargados en el catálogo."),
    ).toBeInTheDocument();
  });

  it("shows loading, error and retry states", async () => {
    let release!: () => void;
    catalogGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando el catálogo de ejercicios" }),
    ).toBeInTheDocument();
    catalogGate = null;
    failCatalog = true;
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar la biblioteca de ejercicios",
    );
    failCatalog = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Press de banca con barra")).toBeInTheDocument();
    expect(catalogRequests.length).toBeGreaterThanOrEqual(2);
  });
});

describe("LibraryScreen detail modal", () => {
  it("shows Spanish instructions and secondary/force/mechanic data, then closes with Escape", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    fireEvent.click(
      screen.getByRole("button", { name: "Ver detalle de Press de banca con barra" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Press de banca con barra" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByText("Acostate en el banco")).toBeInTheDocument();
    expect(within(dialog).getByText("Empujá la barra")).toBeInTheDocument();
    expect(within(dialog).queryByText("Lie on the bench")).toBeNull();
    expect(within(dialog).getByText("Músculos secundarios")).toBeInTheDocument();
    expect(within(dialog).getByText("Tríceps")).toBeInTheDocument();
    expect(within(dialog).getByText("Hombros")).toBeInTheDocument();
    expect(within(dialog).getByText("Empuje")).toBeInTheDocument();
    expect(within(dialog).getByText("Compuesto")).toBeInTheDocument();
    expect(
      within(dialog).getByRole("img", { name: "Imagen de Press de banca con barra" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Usar en rutina" })).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Crear rutina a mano" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("falls back to English instructions, works without an image and closes with the button", async () => {
    renderScreen();
    await screen.findByText("Band Pull Apart");
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle de Band Pull Apart" }));
    const dialog = screen.getByRole("dialog", { name: "Band Pull Apart" });
    expect(within(dialog).getByText("Pull the band apart")).toBeInTheDocument();
    expect(within(dialog).queryByRole("img")).toBeNull();
    expect(within(dialog).getByText("Sin músculos secundarios")).toBeInTheDocument();
    expect(within(dialog).getByText("Tracción")).toBeInTheDocument();
    expect(within(dialog).getByText("Aislado")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cerrar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("uses an exercise in a routine from the detail modal", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    fireEvent.click(
      screen.getByRole("button", { name: "Ver detalle de Press de banca con barra" }),
    );
    const detail = screen.getByRole("dialog", { name: "Press de banca con barra" });
    fireEvent.click(within(detail).getByRole("button", { name: "Usar en rutina" }));
    const routine = screen.getByRole("dialog", { name: "Crear rutina a mano" });
    expect(within(routine).getByRole("listitem", { name: "Ejercicio 1" })).toHaveTextContent(
      "Press de banca con barra",
    );
    expect(within(routine).getByLabelText("Fecha")).toHaveValue("2026-12-19");
    fireEvent.click(within(routine).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("LibraryScreen visual media", () => {
  const media: ExerciseMediaWire[] = [
    {
      id: "repdb-1",
      exercise_id: "ex-media",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/repdb/pose.webp",
      position: 0,
      source: "repdb",
      license: "RepDB Free Tier License v1.0",
      attribution_text: "Exercise data by RepDB (repdb.co)",
      match_confidence: "high",
    },
  ];
  const mediaExercise: ExerciseCatalogWire = {
    ...bench,
    id: "ex-media",
    name: "Band Pull Apart",
    name_es: "Apertura con banda",
    images: [],
    media,
  };

  it("uses ExerciseMedia in catalog cards with accessible attribution and no legacy thumbnail", async () => {
    server.use(
      http.get("http://test.local/api/exercise/catalog", () => HttpResponse.json([mediaExercise])),
    );
    renderScreen();
    const card = await screen.findByRole("article", { name: "Apertura con banda" });
    expect(
      within(card).getByRole("img", { name: "Imagen de Apertura con banda" }),
    ).toHaveAttribute("src", media[0].url);
    expect(within(card).getByText("Exercise data by RepDB (repdb.co)")).toBeInTheDocument();
    const figure = card.querySelector("figure");
    expect(figure?.getAttribute("title")).toContain("Exercise data by RepDB (repdb.co)");
  });

  it("renders ExerciseMedia and the manual media manager in the detail modal", async () => {
    const youtube: ExerciseMediaWire = {
      id: "yt-1",
      exercise_id: "ex-media",
      type: "youtube",
      url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      position: 0,
      source: "exercemus",
      license: "CC BY-SA 4.0",
      attribution_text: "Video por autora / exercemus",
      match_confidence: "high",
    };
    server.use(
      http.get("http://test.local/api/exercise/catalog", () =>
        HttpResponse.json([{ ...mediaExercise, media: [youtube] }]),
      ),
    );
    renderScreen();
    await screen.findByRole("article", { name: "Apertura con banda" });
    fireEvent.click(
      screen.getByRole("button", { name: "Ver detalle de Apertura con banda" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Apertura con banda" });
    expect(within(dialog).getByRole("button", { name: "Ver video" })).toBeInTheDocument();
    expect(dialog.querySelector("iframe")).toBeNull();
    expect(
      within(dialog).getAllByText("Video por autora / exercemus").length,
    ).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByRole("heading", { name: "Medios visuales" })).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Agregar medio" }),
    ).toHaveClass("min-h-11");
  });
});

describe("LibraryScreen manual routine creation", () => {
  function openBlankRoutine(): HTMLElement {
    fireEvent.click(screen.getByRole("button", { name: "Crear rutina a mano" }));
    return screen.getByRole("dialog", { name: "Crear rutina a mano" });
  }

  function addExerciseFromPicker(dialog: HTMLElement, exerciseId: string): void {
    fireEvent.change(within(dialog).getByLabelText("Agregar ejercicio"), {
      target: { value: exerciseId },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar a la rutina" }));
  }

  it("adds/removes items, builds reps and duration items and POSTs a manual routine", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const dialog = openBlankRoutine();

    expect(within(dialog).getByLabelText("Fecha")).toHaveValue("2026-12-19");
    expect(within(dialog).getByText("Todavía no agregaste ejercicios.")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("Título de la rutina"), {
      target: { value: "Rutina de prueba" },
    });
    fireEvent.change(within(dialog).getByLabelText("Foco"), {
      target: { value: "Fuerza y core" },
    });
    fireEvent.change(within(dialog).getByLabelText("Minutos planificados"), {
      target: { value: "20" },
    });
    fireEvent.change(within(dialog).getByLabelText("Minutos estimados"), {
      target: { value: "20" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Bandas elásticas" }));

    addExerciseFromPicker(dialog, "ex-bench");
    addExerciseFromPicker(dialog, "ex-band");

    const itemOne = within(dialog).getByRole("listitem", { name: "Ejercicio 1" });
    fireEvent.change(within(itemOne).getByLabelText("Fase"), { target: { value: "warmup" } });
    fireEvent.change(within(itemOne).getByLabelText("Series"), { target: { value: "2" } });
    fireEvent.change(within(itemOne).getByLabelText("Reps"), { target: { value: "10" } });
    fireEvent.change(within(itemOne).getByLabelText("Descanso (s)"), {
      target: { value: "30" },
    });
    fireEvent.change(within(itemOne).getByLabelText("Peso objetivo (kg, opcional)"), {
      target: { value: "5.5" },
    });
    fireEvent.change(within(itemOne).getByLabelText("Notas (opcional)"), {
      target: { value: "Controlado" },
    });

    const itemTwo = within(dialog).getByRole("listitem", { name: "Ejercicio 2" });
    fireEvent.change(within(itemTwo).getByLabelText("Fase"), { target: { value: "cooldown" } });
    fireEvent.change(within(itemTwo).getByLabelText("Series"), { target: { value: "1" } });
    fireEvent.change(within(itemTwo).getByLabelText("Reps"), { target: { value: "" } });
    fireEvent.change(within(itemTwo).getByLabelText("Duración (s)"), {
      target: { value: "45" },
    });
    fireEvent.change(within(itemTwo).getByLabelText("Descanso (s)"), {
      target: { value: "0" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar rutina" }));

    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies[0]).toEqual({
      date: "2026-12-19",
      title: "Rutina de prueba",
      source: "manual",
      focus: "Fuerza y core",
      planned_minutes: 20,
      estimated_minutes: 20,
      equipment: ["bands"],
      items: [
        {
          position: 0,
          phase: "warmup",
          exercise_id: "ex-bench",
          sets: 2,
          reps: 10,
          rest_seconds: 30,
          target_weight: 5.5,
          notes: "Controlado",
        },
        {
          position: 1,
          phase: "cooldown",
          exercise_id: "ex-band",
          sets: 1,
          duration_seconds: 45,
          rest_seconds: 0,
        },
      ],
    });
    expect(await screen.findByText(/Rutina creada para el sábado 19 de diciembre/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Ir a Hoy/ })).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/",
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("removes items before submit and blocks empty routines locally", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const dialog = openBlankRoutine();
    fireEvent.change(within(dialog).getByLabelText("Título de la rutina"), {
      target: { value: "Rutina vacía" },
    });

    addExerciseFromPicker(dialog, "ex-bench");
    const item = within(dialog).getByRole("listitem", { name: "Ejercicio 1" });
    expect(within(item).getByText("Press de banca con barra")).toBeInTheDocument();
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Quitar Press de banca con barra de la rutina",
      }),
    );
    expect(within(dialog).getByText("Todavía no agregaste ejercicios.")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar rutina" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Agregá al menos un ejercicio a la rutina.",
    );
    expect(postBodies).toHaveLength(0);
  });

  it("handles a 409 occupied date by confirming and retrying with replace=true", async () => {
    firstPostConflict = true;
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const dialog = openBlankRoutine();
    fireEvent.change(within(dialog).getByLabelText("Título de la rutina"), {
      target: { value: "Rutina reemplazo" },
    });
    addExerciseFromPicker(dialog, "ex-bench");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar rutina" }));

    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "ya existe una rutina para esa fecha; envía replace=true para reemplazarla",
    );
    expect(alert).toHaveTextContent("Ya existe una rutina para esa fecha");
    expect(alert).toHaveTextContent(/Ya hay una rutina para el sábado 19 de diciembre/);
    expect(postCount).toBe(1);
    expect(postBodies[0].replace).toBeUndefined();

    fireEvent.click(within(dialog).getByRole("button", { name: "Sí, reemplazar" }));
    await waitFor(() => expect(postBodies).toHaveLength(2));
    expect(postBodies[1].replace).toBe(true);
    expect(postBodies[1].title).toBe("Rutina reemplazo");
    expect(await screen.findByRole("link", { name: /Ir a Hoy/ })).toBeInTheDocument();
  });

  it("surfaces backend validation messages and keeps the modal open", async () => {
    postError = {
      code: "VALIDATION_ERROR",
      message: "cada item debe indicar reps o duration_seconds",
    };
    renderScreen();
    await screen.findByText("Press de banca con barra");
    const dialog = openBlankRoutine();
    fireEvent.change(within(dialog).getByLabelText("Título de la rutina"), {
      target: { value: "Rutina inválida" },
    });
    addExerciseFromPicker(dialog, "ex-bench");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar rutina" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "cada item debe indicar reps o duration_seconds",
    );
    expect(screen.getByRole("dialog", { name: "Crear rutina a mano" })).toBeInTheDocument();
  });
});

describe("LibraryScreen dataset credit", () => {
  it("renders the Spanish dataset credit with a noreferrer upstream link and image note", async () => {
    renderScreen();
    await screen.findByText("Press de banca con barra");

    const credit = screen.getByRole("contentinfo", {
      name: "Crédito del catálogo de ejercicios",
    });
    expect(within(credit).getByText("Crédito del catálogo")).toBeInTheDocument();
    expect(
      within(credit).getByText(/yuhonas\/free-exercise-db \(Unlicense\), adaptados de wrkout\/exercises\.json/),
    ).toBeInTheDocument();
    expect(
      within(credit).getByText(/Las imágenes pertenecen al proyecto upstream y solo se enlazan de forma remota/),
    ).toBeInTheDocument();
    const link = within(credit).getByRole("link", {
      name: "Abrir yuhonas/free-exercise-db en GitHub (se abre en una pestaña nueva)",
    });
    expect(link).toHaveAttribute("href", "https://github.com/yuhonas/free-exercise-db");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
  });
});
