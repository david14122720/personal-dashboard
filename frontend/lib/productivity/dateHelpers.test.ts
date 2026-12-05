import { describe, expect, it } from "vitest";
import { dowOf, inRange } from "@/lib/productivity/dateHelpers";

describe("dateHelpers dowOf", () => {
  it("devuelve el día de la semana con la convención DOW de Postgres (0 = domingo)", () => {
    expect(dowOf("2026-10-11")).toBe(0); // domingo
    expect(dowOf("2026-10-12")).toBe(1); // lunes
    expect(dowOf("2026-10-17")).toBe(6); // sábado
  });

  it("no depende de la zona horaria local: el mediodía UTC evita el corrimiento de día", () => {
    // Mismo día calendario en cualquier TZ del proceso.
    expect(dowOf("2026-01-01")).toBe(4); // jueves
    expect(dowOf("2026-12-31")).toBe(4); // jueves
  });
});

describe("dateHelpers inRange", () => {
  it("incluye ambos extremos del período", () => {
    expect(inRange("2026-10-01", "2026-10-01", "2026-10-31")).toBe(true);
    expect(inRange("2026-10-31", "2026-10-01", "2026-10-31")).toBe(true);
    expect(inRange("2026-10-15", "2026-10-01", "2026-10-31")).toBe(true);
  });

  it("excluye los días fuera del período por un solo día", () => {
    expect(inRange("2026-09-30", "2026-10-01", "2026-10-31")).toBe(false);
    expect(inRange("2026-11-01", "2026-10-01", "2026-10-31")).toBe(false);
  });

  it("compara solo la mitad de fecha de un timestamp RFC 3339", () => {
    expect(inRange("2026-10-01T00:09:00Z", "2026-10-01", "2026-10-31")).toBe(true);
    expect(inRange("2026-10-31T23:59:59-05:00", "2026-10-01", "2026-10-31")).toBe(true);
    // El slice defensivo corta el timestamp, así que el instante posterior al
    // último día no se cuela por comparación léxica.
    expect(inRange("2026-11-01T00:00:00Z", "2026-10-01", "2026-10-31")).toBe(false);
  });

  it("nunca considera dentro del período un valor ausente", () => {
    expect(inRange(null, "2026-10-01", "2026-10-31")).toBe(false);
    expect(inRange(undefined, "2026-10-01", "2026-10-31")).toBe(false);
    expect(inRange("", "2026-10-01", "2026-10-31")).toBe(false);
  });
});
