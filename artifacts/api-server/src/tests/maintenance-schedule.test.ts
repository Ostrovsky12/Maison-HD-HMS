import { describe, expect, it } from "vitest";
import { scheduleInterval, validateIntervalDays } from "../lib/maintenance-schedule.js";

describe("maintenance schedule intervals", () => {
  it("custom days win over the named frequency", () => {
    expect(scheduleInterval({ frequency: "custom", interval_days: 45 })).toBe("45 days");
    expect(scheduleInterval({ frequency: "monthly", interval_days: 45 })).toBe("45 days");
    expect(scheduleInterval({ frequency: "quarterly", interval_days: null })).toBe("3 months");
    expect(scheduleInterval({ frequency: "custom", interval_days: null })).toBe("1 month");
  });
  it("validates interval days", () => {
    expect(validateIntervalDays(undefined)).toBeNull();
    expect(validateIntervalDays("")).toBeNull();
    expect(validateIntervalDays("45")).toBe(45);
    expect(validateIntervalDays(0)).toBe("invalid");
    expect(validateIntervalDays(1.5)).toBe("invalid");
    expect(validateIntervalDays(5000)).toBe("invalid");
  });
});
