import { describe, expect, it } from "vitest";
import {
  addDaysYmd,
  addMonthsYmd,
  bogotaDateAtNoon,
  bogotaDayBounds,
  bogotaDayEnd,
  bogotaDayStart,
  dowYmd,
  endOfMonthYmd,
  formatYmd,
  isValidYmd,
  msUntilNextBogotaMidnight,
  parseYmd,
  startOfMonthYmd,
  startOfWeekYmd,
  todayInBogota,
} from "./bogota";

describe("todayInBogota", () => {
  it("uses the Bogotá calendar at UTC midnight boundaries", () => {
    expect(todayInBogota(new Date("2026-09-24T04:59:59.999Z"))).toBe("2026-09-23");
    expect(todayInBogota(new Date("2026-09-24T05:00:00.000Z"))).toBe("2026-09-24");
  });
});

describe("YYYY-MM-DD calendar arithmetic", () => {
  it("validates real calendar days including leap years", () => {
    expect(isValidYmd("2024-02-29")).toBe(true);
    expect(isValidYmd("2026-02-29")).toBe(false);
    expect(isValidYmd("2026-13-01")).toBe(false);
    expect(isValidYmd("bogus")).toBe(false);
    expect(parseYmd("2026-10-01")).toEqual({ year: 2026, month: 10, day: 1 });
  });

  it("adds days across months, years and leap days", () => {
    expect(addDaysYmd("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysYmd("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDaysYmd("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDaysYmd("bogus", 1)).toBe("bogus");
  });

  it("shifts months clamping to the target month's last day", () => {
    expect(addMonthsYmd("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsYmd("2026-12-01", 1)).toBe("2027-01-01");
    expect(addMonthsYmd("2026-09-01", -11)).toBe("2025-10-01");
  });

  it("computes month and Monday-first week bounds", () => {
    expect(startOfMonthYmd("2026-10-15")).toBe("2026-10-01");
    expect(endOfMonthYmd("2024-02-15")).toBe("2024-02-29");
    expect(dowYmd("2026-10-12")).toBe(1);
    expect(startOfWeekYmd("2026-10-11")).toBe("2026-10-05");
    expect(startOfWeekYmd("2026-10-12")).toBe("2026-10-12");
  });

  it("formats and parses YYYY-MM-DD", () => {
    expect(formatYmd(2026, 9, 1)).toBe("2026-09-01");
    expect(addDaysYmd("2026-09-30", 1)).toBe("2026-10-01");
  });
});

describe("Bogotá day boundaries", () => {
  it("maps a calendar day to its fixed UTC-05:00 instant range", () => {
    expect(bogotaDayStart("2026-10-11")).toBe(Date.parse("2026-10-11T05:00:00.000Z"));
    expect(bogotaDayEnd("2026-10-11")).toBe(Date.parse("2026-10-12T05:00:00.000Z"));
    expect(bogotaDayBounds("2026-10-11")).toEqual({
      start: Date.parse("2026-10-11T05:00:00.000Z"),
      end: Date.parse("2026-10-12T05:00:00.000Z"),
    });
    expect(bogotaDayBounds("2026-02-30")).toBeNull();
    expect(bogotaDateAtNoon("2026-10-11")?.toISOString()).toBe("2026-10-11T17:00:00.000Z");
  });

  it("computes milliseconds until the next Bogotá midnight", () => {
    expect(msUntilNextBogotaMidnight(new Date("2026-10-12T04:00:00.000Z"))).toBe(60 * 60 * 1000);
    expect(msUntilNextBogotaMidnight(new Date("2026-10-12T05:00:00.000Z"))).toBe(24 * 60 * 60 * 1000);
  });
});
