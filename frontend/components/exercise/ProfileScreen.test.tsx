import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  BodySummary,
  ExerciseProfileWire,
  MeasurementWire,
} from "@/lib/api/exercise";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/perfil/",
}));

import ProfileScreen from "./ProfileScreen";

const profileFromBody = (body: Record<string, unknown>): ExerciseProfileWire => ({
  user_id: "u1",
  equipment: (body.equipment as string[]) ?? [],
  level: (body.level as string | null) ?? null,
  goals: (body.goals as string | null) ?? null,
  limitations: (body.limitations as string | null) ?? null,
  days_per_week: (body.days_per_week as number | null) ?? null,
  default_minutes: (body.default_minutes as number | null) ?? null,
  notes: (body.notes as string | null) ?? null,
  height_cm: (body.height_cm as number | null) ?? null,
  birth_date: (body.birth_date as string | null) ?? null,
  sex_for_formula: (body.sex_for_formula as string | null) ?? null,
  activity_level: (body.activity_level as string | null) ?? null,
  target_weight_kg: (body.target_weight_kg as number | null) ?? null,
  bmr_override_kcal: (body.bmr_override_kcal as number | null) ?? null,
  created_at: "2026-12-01T12:00:00Z",
  updated_at: "2026-12-19T12:00:00Z",
});

function bodySummary(weight: number | null): BodySummary {
  const today = "2026-12-19";
  return {
    today,
    height_cm: 180,
    height: 180,
    age: 36,
    current_weight: weight,
    bmi: weight !== null ? 21.6 : null,
    bmi_category: weight !== null ? "normal" : null,
    bmi_note: null,
    bmr_kcal: 1650,
    bmr_source: "estimation",
    bmr_label: "estimación",
    tdee_kcal: 2558,
    tdee_label: "estimación",
    activity_factor: 1.55,
    target_weight: 68,
    distance_to_target: weight !== null ? 68 - weight : null,
    trend: {
      change_7d: null,
      change_30d: null,
      change_90d: null,
      weekly_rate_kg: null,
      moving_average_7d: [],
      target_weight: 68,
      distance_to_target: null,
      latest_date: weight !== null ? today : null,
      days_since_last: weight !== null ? 0 : null,
    },
    missing_fields: weight === null ? ["weight_kg"] : [],
    hints: [],
    profile_complete: weight !== null,
    range: { days: 90, from: "2026-09-21", to: today },
    measurements: [],
  };
}

let storedProfile: ExerciseProfileWire | null = null;
let storedWeight: number | null = null;
let failGet = false;
let putError: { code: string; message: string } | null = null;
let putMeasurementError: { code: string; message: string } | null = null;
let getGate: Promise<void> | null = null;
const getRequests: number[] = [];
const bodyRequests: string[] = [];
const putBodies: Record<string, unknown>[] = [];
const measurementPuts: Record<string, unknown>[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/profile", async () => {
    if (getGate) await getGate;
    getRequests.push(Date.now());
    if (failGet) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(storedProfile);
  }),
  http.get("http://test.local/api/exercise/body", ({ request }) => {
    const url = new URL(request.url);
    bodyRequests.push(url.search);
    return HttpResponse.json(bodySummary(storedWeight));
  }),
  http.put("http://test.local/api/exercise/profile", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    putBodies.push(body);
    if (putError) {
      return HttpResponse.json(putError, { status: 422 });
    }
    storedProfile = profileFromBody(body);
    return HttpResponse.json(storedProfile);
  }),
  http.put("http://test.local/api/exercise/measurements", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    measurementPuts.push(body);
    if (putMeasurementError) {
      return HttpResponse.json(putMeasurementError, { status: 422 });
    }
    storedWeight = Number(body.weight_kg);
    const measurement: MeasurementWire = {
      date: String(body.date ?? "2026-12-19"),
      weight_kg: storedWeight,
      body_fat_pct:
        body.body_fat_pct != null ? Number(body.body_fat_pct) : null,
      waist_cm: body.waist_cm != null ? Number(body.waist_cm) : null,
      notes: (body.notes as string | null) ?? null,
      source: String(body.source ?? "manual"),
    };
    return HttpResponse.json(measurement);
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  storedProfile = null;
  storedWeight = null;
  failGet = false;
  putError = null;
  putMeasurementError = null;
  getGate = null;
  getRequests.length = 0;
  bodyRequests.length = 0;
  putBodies.length = 0;
  measurementPuts.length = 0;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <ProfileScreen />
    </SWRConfig>,
  );
}

describe("ProfileScreen", () => {
  it("renders an empty form when GET /exercise/profile returns null", async () => {
    renderScreen();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Perfil" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(getRequests.length).toBe(1));

    expect(screen.getByLabelText("Nivel")).toHaveValue("");
    expect(screen.getByLabelText("Objetivos")).toHaveValue("");
    expect(screen.getByLabelText("Limitaciones o lesiones")).toHaveValue("");
    expect(screen.getByLabelText("Días por semana")).toHaveValue(null);
    expect(screen.getByLabelText("Minutos por defecto")).toHaveValue(null);
    expect(screen.getByLabelText("Notas para el coach")).toHaveValue("");
    expect(screen.getByLabelText("Altura (cm)")).toHaveValue(null);
    expect(screen.getByLabelText("Fecha de nacimiento")).toHaveValue("");
    expect(screen.getByLabelText("Sexo (para la fórmula)")).toHaveValue("");
    expect(screen.getByLabelText("Nivel de actividad")).toHaveValue("");
    expect(screen.getByLabelText("Peso objetivo (kg)")).toHaveValue(null);
    expect(screen.getByLabelText("TMB manual (kcal/día, opcional)")).toHaveValue(null);
    expect(screen.getByRole("button", { name: "Registrar peso" })).toHaveClass("min-h-11");

    const equipment = screen.getByRole("group", { name: "Equipo disponible" });
    const chips = within(equipment).getAllByRole("button");
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      "Bandas elásticas",
      "Barra",
      "Polea",
      "Mancuernas",
      "Barra Z",
      "Pelota de ejercicio",
      "Rodillo de espuma",
      "Pesas rusas",
      "Máquina",
      "Balón medicinal",
      "Otro",
    ]);
    for (const chip of chips) {
      expect(chip).toHaveAttribute("aria-pressed", "false");
      expect(chip.className).toContain("min-h-11");
    }
    expect(
      screen.getByText(/El peso corporal y los ejercicios sin equipo siempre están incluidos/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Perfil incompleto: completá tu altura, fecha de nacimiento/),
    ).toBeInTheDocument();

    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Perfil" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("renders the Créditos section with every source, license and safe links", async () => {
    renderScreen();
    await screen.findByRole("heading", { name: "Créditos" });
    expect(screen.getByText(/yuhonas\/free-exercise-db \(Unlicense\)/)).toBeInTheDocument();
    expect(screen.getByText(/RepDB Free Tier License v1\.0/)).toBeInTheDocument();
    expect(
      screen.getAllByText("Exercise data by RepDB (repdb.co)").length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/exercemus\/exercises/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/CC BY-SA/).length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByText(/wger\.de\/exercises\.json/).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Medios manuales")).toBeInTheDocument();
    const creditLinks = screen
      .getAllByRole("link")
      .filter((link) => link.closest("section[aria-labelledby='exercise-credits-title']"));
    expect(creditLinks.length).toBeGreaterThanOrEqual(4);
    for (const link of creditLinks) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noreferrer");
    }
  });

  it("saves the full profile with PUT /exercise/profile including body fields", async () => {
    storedWeight = 70;
    renderScreen();
    await screen.findByLabelText("Nivel");

    fireEvent.click(screen.getByRole("button", { name: "Bandas elásticas" }));
    fireEvent.click(screen.getByRole("button", { name: "Mancuernas" }));
    fireEvent.change(screen.getByLabelText("Nivel"), { target: { value: "intermediate" } });
    fireEvent.change(screen.getByLabelText("Objetivos"), {
      target: { value: "Fuerza y constancia" },
    });
    fireEvent.change(screen.getByLabelText("Limitaciones o lesiones"), {
      target: { value: "Molestia leve en rodilla derecha" },
    });
    fireEvent.change(screen.getByLabelText("Días por semana"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Minutos por defecto"), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText("Notas para el coach"), {
      target: { value: "Prefiero entrenar por la mañana" },
    });
    fireEvent.change(screen.getByLabelText("Altura (cm)"), { target: { value: "175.5" } });
    fireEvent.change(screen.getByLabelText("Fecha de nacimiento"), {
      target: { value: "1990-05-10" },
    });
    fireEvent.change(screen.getByLabelText("Sexo (para la fórmula)"), {
      target: { value: "female" },
    });
    fireEvent.change(screen.getByLabelText("Nivel de actividad"), {
      target: { value: "moderate" },
    });
    fireEvent.change(screen.getByLabelText("Peso objetivo (kg)"), {
      target: { value: "68.5" },
    });

    expect(
      screen.getByText(/Perfil completo: Hermes ya cuenta con tu altura/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Solo se usa en la fórmula de TMB/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/tiene prioridad sobre la fórmula de TMB/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      equipment: ["bands", "dumbbell"],
      level: "intermediate",
      goals: "Fuerza y constancia",
      limitations: "Molestia leve en rodilla derecha",
      days_per_week: 3,
      default_minutes: 20,
      notes: "Prefiero entrenar por la mañana",
      height_cm: 175.5,
      birth_date: "1990-05-10",
      sex_for_formula: "female",
      activity_level: "moderate",
      target_weight_kg: 68.5,
      bmr_override_kcal: null,
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Perfil guardado.");
  });

  it("loads an existing profile and clears blank optional fields as null", async () => {
    storedProfile = {
      user_id: "u1",
      equipment: ["bands", "dumbbell"],
      level: "intermediate",
      goals: "Fuerza y constancia",
      limitations: "Molestia leve en rodilla derecha",
      days_per_week: 4,
      default_minutes: 25,
      notes: "Sin saltos",
      height_cm: 175.5,
      birth_date: "1990-05-10",
      sex_for_formula: "female",
      activity_level: "light",
      target_weight_kg: 65.5,
      bmr_override_kcal: 1500,
    };
    storedWeight = 70;
    renderScreen();
    expect(await screen.findByLabelText("Nivel")).toHaveValue("intermediate");
    expect(screen.getByRole("button", { name: "Bandas elásticas" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Mancuernas" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText("Objetivos")).toHaveValue("Fuerza y constancia");
    expect(screen.getByLabelText("Limitaciones o lesiones")).toHaveValue(
      "Molestia leve en rodilla derecha",
    );
    expect(screen.getByLabelText("Días por semana")).toHaveValue(4);
    expect(screen.getByLabelText("Minutos por defecto")).toHaveValue(25);
    expect(screen.getByLabelText("Notas para el coach")).toHaveValue("Sin saltos");
    expect(screen.getByLabelText("Altura (cm)")).toHaveValue(175.5);
    expect(screen.getByLabelText("Fecha de nacimiento")).toHaveValue("1990-05-10");
    expect(screen.getByLabelText("Sexo (para la fórmula)")).toHaveValue("female");
    expect(screen.getByLabelText("Nivel de actividad")).toHaveValue("light");
    expect(screen.getByLabelText("Peso objetivo (kg)")).toHaveValue(65.5);
    expect(screen.getByLabelText("TMB manual (kcal/día, opcional)")).toHaveValue(1500);

    fireEvent.click(screen.getByRole("button", { name: "Bandas elásticas" }));
    fireEvent.change(screen.getByLabelText("Altura (cm)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Fecha de nacimiento"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Sexo (para la fórmula)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Nivel de actividad"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Peso objetivo (kg)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("TMB manual (kcal/día, opcional)"), {
      target: { value: "" },
    });
    fireEvent.change(screen.getByLabelText("Limitaciones o lesiones"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      equipment: ["dumbbell"],
      level: "intermediate",
      goals: "Fuerza y constancia",
      limitations: null,
      days_per_week: 4,
      default_minutes: 25,
      notes: "Sin saltos",
      height_cm: null,
      birth_date: null,
      sex_for_formula: null,
      activity_level: null,
      target_weight_kg: null,
      bmr_override_kcal: null,
    });
  });

  it("validates body profile fields locally before PUT", async () => {
    storedWeight = 70;
    renderScreen();
    await screen.findByLabelText("Altura (cm)");

    const cases: Array<{ label: string; value: string; error: RegExp }> = [
      { label: "Altura (cm)", value: "20", error: /La altura debe ser un número entre 50 y 250/ },
      {
        label: "Fecha de nacimiento",
        value: "2999-01-01",
        error: /La fecha de nacimiento no puede ser futura/,
      },
      {
        label: "Peso objetivo (kg)",
        value: "10",
        error: /El peso objetivo debe ser un número entre 20 y 500/,
      },
      {
        label: "TMB manual (kcal/día, opcional)",
        value: "100",
        error: /La TMB manual debe ser un entero entre 500 y 10000/,
      },
    ];
    for (const entry of cases) {
      fireEvent.change(screen.getByLabelText(entry.label), {
        target: { value: entry.value },
      });
      fireEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(entry.error);
      fireEvent.change(screen.getByLabelText(entry.label), { target: { value: "" } });
    }
    expect(putBodies).toHaveLength(0);
  });

  it("opens the shared weight modal and revalidates body after registering weight", async () => {
    storedWeight = null;
    storedProfile = {
      user_id: "u1",
      equipment: [],
      level: "beginner",
      goals: null,
      limitations: "Ninguna",
      days_per_week: 3,
      default_minutes: 20,
      notes: null,
      height_cm: 180,
      birth_date: "1990-05-10",
      sex_for_formula: "male",
      activity_level: "moderate",
      target_weight_kg: 75,
      bmr_override_kcal: null,
    };
    renderScreen();
    await screen.findByLabelText("Altura (cm)");
    expect(
      screen.getByText(/Perfil incompleto: completá tu altura, fecha de nacimiento/),
    ).toBeInTheDocument();
    await waitFor(() => expect(bodyRequests).toContain("?range=90d"));

    fireEvent.click(screen.getByRole("button", { name: "Registrar peso" }));
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    expect(within(dialog).getByLabelText("Fecha").className).toContain("min-h-11");
    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "70.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "22.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Cintura (cm)"), {
      target: { value: "82" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas"), {
      target: { value: "En ayunas" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    await waitFor(() => expect(measurementPuts).toHaveLength(1));
    expect(measurementPuts[0]).toMatchObject({
      weight_kg: 70.5,
      body_fat_pct: 22.5,
      waist_cm: 82,
      notes: "En ayunas",
      source: "manual",
    });
    expect(measurementPuts[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await screen.findByRole("status")).toHaveTextContent("Peso registrado.");
    expect(screen.queryByRole("dialog", { name: "Registrar peso" })).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByText(/Perfil completo: Hermes ya cuenta con tu altura/),
      ).toBeInTheDocument(),
    );
    expect(bodyRequests.length).toBeGreaterThanOrEqual(2);
  });

  it("validates days_per_week locally and surfaces serverMessage errors", async () => {
    renderScreen();
    await screen.findByLabelText("Días por semana");
    fireEvent.change(screen.getByLabelText("Días por semana"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Los días por semana deben ser un número entero entre 1 y 7.",
    );
    expect(putBodies).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Días por semana"), { target: { value: "3" } });
    putError = {
      code: "VALIDATION_ERROR",
      message: "days_per_week debe ser un entero entre 1 y 7",
    };
    fireEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "days_per_week debe ser un entero entre 1 y 7",
    );
    expect(putBodies).toHaveLength(1);
  });

  it("shows loading, error and retry states for GET /exercise/profile", async () => {
    let release!: () => void;
    getGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando tu perfil de ejercicio" }),
    ).toBeInTheDocument();
    getGate = null;
    failGet = true;
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar tu perfil de ejercicio",
    );
    failGet = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByLabelText("Nivel")).toBeInTheDocument();
    expect(getRequests.length).toBeGreaterThanOrEqual(2);
  });
});
