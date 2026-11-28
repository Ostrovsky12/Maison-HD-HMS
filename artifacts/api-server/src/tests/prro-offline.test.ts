import { describe, expect, it } from "vitest";
import {
  buildOfflinePackage, crc32, offlineBudget, offlineControlNumber, offlineFiscalNumber, parseOfflinePackage,
} from "../services/prro-offline.js";

describe("PRRO offline mode (DPS API, 'Офлайн сесія')", () => {
  it("computes the control number exactly as the DPS example", () => {
    // Example from the DPS fiscal-server API description: 5008.3.4758
    expect(offlineControlNumber({
      seed: "179625192271939", date: "20082020", time: "142338", localNumber: 10,
      fiscalNumber: "4000002411", cashDeskNumber: "10",
      prevDocHash: "cdd68bb111f8993f3603f0179341571b35b73a07d5acee9b28fbfb714698e1b3",
    })).toBe(4758);
    expect(crc32("123456789")).toBe(0xCBF43926);
  });

  it("formats offline fiscal numbers", () => {
    expect(offlineFiscalNumber("82563", 25, 6127)).toBe("82563.25.6127");
    expect(() => offlineFiscalNumber("0", 1, 1)).toThrow();
  });

  it("packs and unpacks offline packages with 4-byte sizes", () => {
    const docs = [Buffer.from("first"), Buffer.from("второй документ")];
    const pack = buildOfflinePackage(docs);
    expect(pack.readUInt32LE(0)).toBe(5);
    expect(parseOfflinePackage(pack).map(doc => doc.toString())).toEqual(["first", "второй документ"]);
    expect(() => buildOfflinePackage(Array.from({ length: 101 }, () => Buffer.from("x")))).toThrow();
  });

  it("enforces 36 h per session and 168 h per month", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    expect(offlineBudget({ startedAt: new Date(now.getTime() - 35 * 3600_000), now, usedMonthMinutes: 0, usedMonth: null }).allowed).toBe(true);
    expect(offlineBudget({ startedAt: new Date(now.getTime() - 36 * 3600_000), now, usedMonthMinutes: 0, usedMonth: null }).allowed).toBe(false);
    expect(offlineBudget({ startedAt: new Date(now.getTime() - 3600_000), now, usedMonthMinutes: 167 * 60, usedMonth: "2026-11" }).allowed).toBe(false);
    expect(offlineBudget({ startedAt: new Date(now.getTime() - 3600_000), now, usedMonthMinutes: 167 * 60, usedMonth: "2026-10" }).allowed).toBe(true);
  });
});
