import { describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { resolvePayment } from "../lib/fb-settlement.js";

describe("payment amounts", () => {
  it("keeps only the bill amount in the drawer and returns change", () => {
    expect(resolvePayment("100.00", { paymentMethod: "cash", paidAmount: 200 }))
      .toMatchObject({ due: 10000, cash: 10000, change: 10000, method: "cash" });
  });
  it("splits mixed payments and takes change from cash only", () => {
    expect(resolvePayment("100", { payments: [{ method: "cash", amount: 80 }, { method: "card", amount: 40 }] }))
      .toMatchObject({ cash: 6000, change: 2000, method: "mixed" });
  });
  it("includes discount and tip in the amount due", () => {
    expect(resolvePayment("100", { paymentMethod: "pos", discountAmount: 10, tipAmount: 9, paidAmount: 99 }))
      .toMatchObject({ due: 9900, tip: 900, cash: 0 });
  });
  it.each([
    [{ paymentMethod: "cash", paidAmount: 90 }],
    [{ paymentMethod: "pos", paidAmount: 120 }],
    [{ payments: [{ method: "card", amount: 50 }] }],
    [{ discountAmount: 150 }],
    [{ tipAmount: -5 }],
    [{ payments: [{ method: "cash", amount: -1 }, { method: "card", amount: 101 }] }],
  ])("rejects %j", (body) => {
    expect(() => resolvePayment("100", body)).toThrow();
  });
});
