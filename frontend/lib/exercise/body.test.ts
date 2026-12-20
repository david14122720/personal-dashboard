import { describe, expect, it } from "vitest";
import {
  bmiCategoryDisplay,
  bodyBmrLabel,
  bodyMeasurementSourceLabel,
  bodyMissingFieldLabel,
  bodyTdeeLabel,
  buildBodyWeightSeries,
  formatSignedKg,
  isValidBirthDate,
  parseOptionalDecimalInRange,
  parseOptionalIntegerInRange,
} from "./body";

describe("body form parsing helpers", () => {
  it("parses optional decimals with backend bounds and 2 decimal places", () => {
    expect(parseOptionalDecimalInRange("", 50, 250)).toEqual({
      value: null,
      invalid: false,
    });
    expect(parseOptionalDecimalInRange("175.5", 50, 250)).toEqual({
      value: 175.5,
      invalid: false,
    });
    expect(parseOptionalDecimalInRange("175.555", 50, 250).invalid).toBe(true);
    expect(parseOptionalDecimalInRange("20", 50, 250).invalid).toBe(true);
    expect(parseOptionalDecimalInRange("abc", 50, 250).invalid).toBe(true);
    expect(parseOptionalDecimalInRange("-70", 20, 500).invalid).toBe(true);
  });

  it("parses optional integers inside the BMR bounds", () => {
    expect(parseOptionalIntegerInRange("", 500, 10000)).toEqual({
      value: null,
      invalid: false,
    });
    expect(parseOptionalIntegerInRange("1650", 500, 10000)).toEqual({
      value: 1650,
      invalid: false,
    });
    expect(parseOptionalIntegerInRange("1650.5", 500, 10000).invalid).toBe(true);
    expect(parseOptionalIntegerInRange("100", 500, 10000).invalid).toBe(true);
  });

  it("validates birth dates against the 1900 bound and Bogotá today", () => {
    expect(isValidBirthDate("", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("1990-05-10", "2026-12-19")).toBe(true);
    expect(isValidBirthDate("2026-12-19", "2026-12-19")).toBe(true);
    expect(isValidBirthDate("2026-12-20", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("1899-12-31", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("not-a-date", "2026-12-19")).toBe(false);
  });
});

describe("body labels and formatting", () => {
  it("maps backend missing fields to Spanish labels", () => {
    expect(bodyMissingFieldLabel("height_cm")).toBe("Altura (cm)");
    expect(bodyMissingFieldLabel("birth_date")).toBe("Fecha de nacimiento");
    expect(bodyMissingFieldLabel("weight_kg")).toBe("Peso actual");
    expect(bodyMissingFieldLabel("sex_for_formula")).toBe("Sexo para la fórmula");
    expect(bodyMissingFieldLabel("activity_level")).toBe("Nivel de actividad");
    expect(bodyMissingFieldLabel("custom")).toBe("custom");
  });

  it("uses estimation/manual BMR and TDEE labels without inventing a source", () => {
    expect(bodyBmrLabel("estimation", "estimación")).toBe("estimación");
    expect(bodyBmrLabel("manual", null)).toBe("manual");
    expect(bodyBmrLabel("estimation", null)).toBe("estimación");
    expect(bodyBmrLabel(null, null)).toBeNull();
    expect(bodyTdeeLabel("estimación")).toBe("estimación");
    expect(bodyTdeeLabel(null)).toBe("estimación");
  });

  it("formats signed kg deltas and calorie source labels", () => {
    expect(formatSignedKg(-1.5)).toBe("-1,5 kg");
    expect(formatSignedKg(0.5)).toBe("+0,5 kg");
    expect(formatSignedKg(0)).toBe("0 kg");
    expect(formatSignedKg(null)).toBe("—");
    expect(bodyMeasurementSourceLabel("manual")).toBe("Manual");
    expect(bodyMeasurementSourceLabel("agent")).toBe("Agente");
    expect(bodyMeasurementSourceLabel("import")).toBe("Importado");
    expect(bmiCategoryDisplay("obesidad I")).toBe("Obesidad I");
  });
});

describe("buildBodyWeightSeries", () => {
  it("sorts measurements and attaches the 7-day moving average and target", () => {
    const series = buildBodyWeightSeries({
      target_weight: 68,
      trend: {
        target_weight: 68,
        moving_average_7d: [
          { date: "2026-12-19", weight: 70.8 },
          { date: "2026-12-10", weight: 72 },
        ],
      },
      measurements: [
        {
          date: "2026-12-19",
          weight: 70.5,
          body_fat: 23,
          waist: 82,
          notes: null,
          source: "manual",
        },
        {
          date: "2026-12-10",
          weight: 72,
          body_fat: 24,
          waist: 84,
          notes: null,
          source: "manual",
        },
        {
          date: "2026-12-15",
          weight: 71,
          body_fat: null,
          waist: null,
          notes: null,
          source: "agent",
        },
      ],
    });
    expect(series.targetWeight).toBe(68);
    expect(series.points).toHaveLength(3);
    expect(series.points.map((point) => point.date)).toEqual([
      "2026-12-10",
      "2026-12-15",
      "2026-12-19",
    ]);
    expect(series.points[0]).toMatchObject({
      label: "jue 10 de dic",
      weight: 72,
      movingAverage: 72,
    });
    expect(series.points[1]).toMatchObject({
      label: "mar 15 de dic",
      weight: 71,
      movingAverage: null,
    });
    expect(series.points[2]).toMatchObject({
      label: "sáb 19 de dic",
      weight: 70.5,
      movingAverage: 70.8,
    });
  });

  it("handles an empty body payload honestly", () => {
    const series = buildBodyWeightSeries({
      target_weight: null,
      trend: null,
      measurements: [],
    });
    expect(series).toEqual({ points: [], targetWeight: null });
  });
});
