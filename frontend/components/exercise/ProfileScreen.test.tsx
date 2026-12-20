import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ExerciseProfileWire } from "@/lib/api/exercise";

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
  created_at: "2026-12-01T12:00:00Z",
  updated_at: "2026-12-19T12:00:00Z",
});

let storedProfile: ExerciseProfileWire | null = null;
let failGet = false;
let putError: { code: string; message: string } | null = null;
let getGate: Promise<void> | null = null;
const getRequests: number[] = [];
const putBodies: Record<string, unknown>[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/profile", async () => {
    if (getGate) await getGate;
    getRequests.push(Date.now());
    if (failGet) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(storedProfile);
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
);

beforeAll(() => server.listen());
beforeEach(() => {
  storedProfile = null;
  failGet = false;
  putError = null;
  getGate = null;
  getRequests.length = 0;
  putBodies.length = 0;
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
      screen.getByText(/Perfil incompleto: agregá tu nivel y tus limitaciones/),
    ).toBeInTheDocument();

    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Perfil" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("saves the full profile with PUT /exercise/profile", async () => {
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

    expect(
      screen.getByText(/Perfil completo: Hermes ya cuenta con tu nivel y tus limitaciones/),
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
    };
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

    fireEvent.click(screen.getByRole("button", { name: "Bandas elásticas" }));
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
    });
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
