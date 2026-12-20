import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { BodyMeasurementPoint, MeasurementWire } from "@/lib/api/exercise";

vi.mock("@/lib/exercise/exercise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/exercise/exercise")>();
  return { ...actual, todayInBogota: () => "2026-12-19" };
});

import WeightLogModal from "./WeightLogModal";

const putBodies: Record<string, unknown>[] = [];
const patchCalls: Array<{ date: string; body: Record<string, unknown> }> = [];
let putError: { code: string; message: string } | null = null;
let patchError: { code: string; message: string } | null = null;

function measurementFromPut(body: Record<string, unknown>): MeasurementWire {
  return {
    date: String(body.date ?? "2026-12-19"),
    weight_kg: Number(body.weight_kg),
    body_fat_pct: body.body_fat_pct != null ? Number(body.body_fat_pct) : null,
    waist_cm: body.waist_cm != null ? Number(body.waist_cm) : null,
    notes: (body.notes as string | null) ?? null,
    source: String(body.source ?? "manual"),
  };
}

const server = setupServer(
  http.put("http://test.local/api/exercise/measurements", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    putBodies.push(body);
    if (putError) return HttpResponse.json(putError, { status: 422 });
    return HttpResponse.json(measurementFromPut(body));
  }),
  http.patch(
    "http://test.local/api/exercise/measurements/:date",
    async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      patchCalls.push({ date: params.date as string, body });
      if (patchError) return HttpResponse.json(patchError, { status: 422 });
      return HttpResponse.json({
        date: params.date as string,
        weight_kg: Number(body.weight_kg),
        body_fat_pct:
          body.body_fat_pct != null ? Number(body.body_fat_pct) : null,
        waist_cm: body.waist_cm != null ? Number(body.waist_cm) : null,
        notes: (body.notes as string | null) ?? null,
        source: "manual",
      });
    },
  ),
);

beforeAll(() => server.listen());
beforeEach(() => {
  putBodies.length = 0;
  patchCalls.length = 0;
  putError = null;
  patchError = null;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderModal(
  props: Partial<React.ComponentProps<typeof WeightLogModal>> = {},
) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const view = render(
    <SWRConfig
      value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}
    >
      <WeightLogModal onClose={onClose} onSaved={onSaved} {...props} />
    </SWRConfig>,
  );
  return { onClose, onSaved, ...view };
}

const editMeasurement: BodyMeasurementPoint = {
  date: "2026-12-15",
  weight: 70.5,
  body_fat: 22.5,
  waist: 82,
  notes: "En ayunas",
  source: "manual",
};

describe("WeightLogModal", () => {
  it("creates a measurement with PUT /exercise/measurements and defaults date to Bogotá today", async () => {
    const { onClose, onSaved } = renderModal();
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    expect(within(dialog).getByLabelText("Fecha")).toHaveValue("2026-12-19");
    expect(within(dialog).getByLabelText("Peso (kg)")).toHaveClass("min-h-11");

    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "70.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "22.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Cintura (cm)"), {
      target: { value: "80" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas"), {
      target: { value: "  En ayunas  " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      date: "2026-12-19",
      weight_kg: 70.5,
      body_fat_pct: 22.5,
      waist_cm: 80,
      notes: "En ayunas",
      source: "manual",
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSaved).toHaveBeenCalledWith("Peso registrado.");
  });

  it("omits blank optional fields and sends a past edited date on PUT", async () => {
    const { onClose } = renderModal();
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    fireEvent.change(within(dialog).getByLabelText("Fecha"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "68" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      date: "2026-12-01",
      weight_kg: 68,
      source: "manual",
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("validates required/range/date fields locally without sending a request", async () => {
    renderModal();
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    const submit = () =>
      fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    submit();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Ingresá tu peso.",
    );

    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "5" },
    });
    submit();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      /El peso debe ser un número entre 20 y 500 kg/,
    );

    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "70" },
    });
    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "95" },
    });
    submit();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      /La grasa corporal debe ser un número entre 1 y 80/,
    );

    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "" },
    });
    fireEvent.change(within(dialog).getByLabelText("Cintura (cm)"), {
      target: { value: "10" },
    });
    submit();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      /La cintura debe ser un número entre 30 y 300/,
    );

    fireEvent.change(within(dialog).getByLabelText("Cintura (cm)"), {
      target: { value: "" },
    });
    fireEvent.change(within(dialog).getByLabelText("Fecha"), {
      target: { value: "2026-12-20" },
    });
    submit();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "La fecha no puede ser futura.",
    );
    expect(putBodies).toHaveLength(0);
  });

  it("keeps the modal open and surfaces server validation errors", async () => {
    putError = {
      code: "VALIDATION_ERROR",
      message: "weight_kg debe ser un número entre 20 y 500 kg",
    };
    const { onClose } = renderModal();
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "70" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "weight_kg debe ser un número entre 20 y 500 kg",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Registrar peso" })).toBeInTheDocument();
  });

  it("edits an existing measurement with PATCH and sends explicit nulls to clear options", async () => {
    const { onClose, onSaved } = renderModal({
      mode: "edit",
      measurement: editMeasurement,
    });
    const dialog = screen.getByRole("dialog", { name: "Editar medición" });
    expect(within(dialog).getByLabelText("Fecha")).toHaveValue("2026-12-15");
    expect(within(dialog).getByLabelText("Fecha")).toHaveAttribute("readonly");
    expect(within(dialog).getByLabelText("Peso (kg)")).toHaveValue(70.5);
    expect(within(dialog).getByLabelText("Grasa corporal (%)")).toHaveValue(22.5);
    expect(within(dialog).getByLabelText("Cintura (cm)")).toHaveValue(82);
    expect(within(dialog).getByLabelText("Notas")).toHaveValue("En ayunas");

    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "69.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas"), {
      target: { value: "   " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));

    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]).toEqual({
      date: "2026-12-15",
      body: {
        weight_kg: 69.5,
        body_fat_pct: null,
        waist_cm: 82,
        notes: null,
      },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSaved).toHaveBeenCalledWith("Medición actualizada.");
  });

  it("surfaces PATCH server errors inside the edit dialog", async () => {
    patchError = {
      code: "VALIDATION_ERROR",
      message: "body_fat_pct debe ser un número entre 1 y 80",
    };
    const { onClose } = renderModal({
      mode: "edit",
      measurement: editMeasurement,
    });
    const dialog = screen.getByRole("dialog", { name: "Editar medición" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "body_fat_pct debe ser un número entre 1 y 80",
    );
    expect(onClose).not.toHaveBeenCalled();
  });
});
