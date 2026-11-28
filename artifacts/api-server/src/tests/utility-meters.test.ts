import { describe, expect, it } from "vitest";
import { checkReadingOrder, monthRange } from "../lib/utility-meters.js";

describe("utility meter helpers", () => {
  it("checks reading order", () => {
    const prev = { value: 100, reading_date: "2026-09-01" };
    const next = { value: 200, reading_date: "2026-10-01" };
    expect(checkReadingOrder(150, prev, next, false)).toEqual({ ok: true });
    expect(checkReadingOrder(90, prev, null, false)).toMatchObject({ ok: false, code: "LOWER_THAN_PREVIOUS" });
    expect(checkReadingOrder(90, prev, null, true)).toEqual({ ok: true });
    expect(checkReadingOrder(250, prev, next, false)).toMatchObject({ ok: false, code: "HIGHER_THAN_NEXT" });
    expect(checkReadingOrder(250, prev, { ...next, is_reset: true }, false)).toEqual({ ok: true });
    expect(checkReadingOrder(-1, null, null, false)).toMatchObject({ code: "INVALID_VALUE" });
    expect(checkReadingOrder(Number.NaN, null, null, false)).toMatchObject({ code: "INVALID_VALUE" });
  });
  it("month ranges", () => {
    expect(monthRange("2026-12")).toEqual({ from: "2026-12-01", to: "2027-01-01" });
    expect(monthRange("2026-02")).toEqual({ from: "2026-02-01", to: "2026-03-01" });
    expect(monthRange("2026-13")).toBeNull();
    expect(monthRange(undefined, new Date("2026-11-28T10:00:00Z"))).toEqual({ from: "2026-11-01", to: "2026-12-01" });
  });
});
