import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
vi.mock("../lib/poster-order-bridge.js", () => ({ bridgeAccount: vi.fn(), bridgeCall: vi.fn(), assertRemoteUnchanged: vi.fn() }));
vi.mock("../lib/fb-service-points.js", async importOriginal => ({ ...await importOriginal<any>(), readServicePointBill: vi.fn() }));
import { posterQrUrl, preparePosterPayment } from "../lib/poster-qr-payment.js";
import { readServicePointBill } from "../lib/fb-service-points.js";
import { bridgeAccount, assertRemoteUnchanged } from "../lib/poster-order-bridge.js";
describe("Poster QR table redirect safety", () => {
  it("allows table links only on the provider HTTPS domain", () => {
    expect(posterQrUrl("https://menu.ps.me/house1")).toBe("https://menu.ps.me/house1");
    expect(posterQrUrl("https://qr.ps.me/#AbC123xy")).toBe("https://qr.ps.me/#AbC123xy");
    for (const url of ["http://menu.ps.me/x", "https://menu.ps.me.evil.test/x", "https://evil.test/x",
      "javascript:alert(1)", "https://user:pass@menu.ps.me/x", "https://menu.ps.me/", "https://menu.ps.me:444/x",
      "https://qr.ps.me/", "https://qr.ps.me/#", "https://qr.ps.me/#javascript:alert(1)",
      "https://menu.ps.me/#AbC123xy", "https://qr.ps.me/?redirect=https://evil.test#AbC123xy"])
      expect(posterQrUrl(url)).toBeNull();
  });
  it("refuses a stale order, changed total and unaccepted items before any provider call", async () => {
    for (const bill of [
      { order: null },
      { order: { id: 8, totalAmount: 50 }, payable: true },
      { order: { id: 7, totalAmount: 60 }, payable: true },
      { order: { id: 7, totalAmount: 50 }, payable: false },
    ]) {
      vi.mocked(readServicePointBill).mockResolvedValue(bill as any);
      await expect(preparePosterPayment("dogoda", 56, 7, 50)).rejects.toThrow(/змінився/);
    }
  });
  it("returns only a table redirect after rechecking the exact unpaid bill", async () => {
    const state = { status: "synced", remoteOrderId: 500, spotId: 1, tabletId: 2, tableId: 3,
      accountBinding: createHash("sha256").update("fixture").digest("hex"),
      quantities: { "200": 1 }, prices: { "200": 50 } };
    vi.mocked(bridgeAccount).mockResolvedValue({ account: { apiKey: "fixture" }, config: {
      enabled: true, spotId: 1, tabletId: 2, waiterId: 1, tableMap: { "56": 3 }, productMap: { "20": 200 },
      qrPaymentLinks: { "56": "https://qr.ps.me/#AbC123xy" },
    } });
    vi.mocked(readServicePointBill).mockResolvedValue({ orgId: 1, payable: true,
      order: { id: 7, totalAmount: 50 } } as any);
    const database = { query: vi.fn(async (sql: string) => ({ rows: sql.includes("fb_order_items")
      ? [{ status: "pending", confirmed_at: "2026-12-03" }]
      : [{ id: 7, status: "open", paid_amount: 0, total_amount: 50, poster_sync: state }] })) };
    const call = vi.fn().mockResolvedValue([{ payed_sum: 0 }]);
    expect(await preparePosterPayment("dogoda", 56, 7, 50, database, call)).toMatchObject({
      url: "https://qr.ps.me/#AbC123xy",
    });
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0][1]).toBe("dash.getTransaction");
    expect(assertRemoteUnchanged).toHaveBeenCalled();
    expect(database.query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
  });
});
