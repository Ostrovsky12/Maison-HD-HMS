import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteBillSnapshot, reconcilePosterBill } from "../lib/poster-bill-sync.js";
const state: any = { remoteOrderId: 500, tableId: 1, quantities: { "200": 1 }, prices: { "200": 50 }, status: "synced" };
const config: any = { spotId: 1, productMap: { "20": 200 } };
const order: any = { id: 7, table_id: 56, total_amount: "50.00" };
const items = [{ id: 1, status: "pending", sent_at: "2026-12-03" }];
let remote: any, client: any;
beforeEach(() => {
  remote = { transaction_id: 500, table_id: 1, spot_id: 1, status: 1, payed_sum: 0,
    products: [{ product_id: 200, num: 1, product_price: 5000 }] };
  client = { query: vi.fn(async (sql: string) => {
    if (sql.startsWith("SELECT id,name")) return { rows: [{ id: 20, name: "Страва" }] };
    if (sql.startsWith("SELECT status")) return { rows: [{ status: "open" }] };
    if (sql.includes("RETURNING id")) return { rows: [{ id: 7 }] };
    return { rows: [] };
  }) };
});
describe("Poster bill read reconciliation", () => {
  it("leaves matching open bills untouched", async () => {
    expect(await reconcilePosterBill(client, 1, order, items, structuredClone(state), config, remote)).toBe("same");
    expect(client.query).not.toHaveBeenCalled();
  });
  it("imports additive cashier edits once and updates the baseline", async () => {
    remote.products[0].num = 2;
    const s = structuredClone(state);
    expect(await reconcilePosterBill(client, 1, order, items, s, config, remote)).toBe("changed");
    expect(client.query.mock.calls.filter(([sql]: any[]) => sql.includes("INSERT INTO fb_order_items"))).toHaveLength(1);
    expect(s.quantities["200"]).toBe(2);
    expect(await reconcilePosterBill(client, 1, order, items, s, config, remote)).toBe("same");
  });
  it("refuses ambiguous reverse mappings and never imports another tenant's item", async () => {
    remote.products[0].num = 2;
    await expect(reconcilePosterBill(client, 1, order, items, structuredClone(state),
      { ...config, productMap: { "20": 200, "21": 200 } }, remote)).rejects.toThrow(/однозначно/);
    expect(client.query).not.toHaveBeenCalled();
  });
  it("rejects wrong tables, prices, modifiers and decreases", () => {
    for (const patch of [{ table_id: 9 }, { products: [] },
      { products: [{ product_id: 200, num: 1, product_price: 6000 }] },
      { products: [{ product_id: 200, num: 1, product_price: 5000, modification_id: 1 }] }])
      expect(() => remoteBillSnapshot({ ...remote, ...patch }, state, config)).toThrow();
  });
  it("mirrors a verified paid closure without a second stock or fiscal operation", async () => {
    remote.status = 2; remote.payed_sum = 5000; remote.pay_type = 2;
    expect(await reconcilePosterBill(client, 1, order, items, structuredClone(state), config, remote)).toBe("closed");
    expect(client.query.mock.calls.some(([sql]: any[]) => /stock|fiscal_documents|cash_in/.test(sql))).toBe(false);
    expect(client.query.mock.calls.some(([sql]: any[]) => sql.includes("current_order_id=$3"))).toBe(true);
  });
  it("never treats unpaid closure, a partial amount or unsent additions as paid", async () => {
    remote.status = 2;
    await expect(reconcilePosterBill(client, 1, order, items, state, config, remote)).rejects.toThrow(/звірки/);
    remote.payed_sum = 2000; remote.pay_type = 2;
    await expect(reconcilePosterBill(client, 1, order, items, state, config, remote)).rejects.toThrow(/звірки/);
    remote.payed_sum = 5000;
    await expect(reconcilePosterBill(client, 1, order, [{ status: "pending" }], state, config, remote)).rejects.toThrow(/звірки/);
    expect(client.query).not.toHaveBeenCalled();
  });
});
