import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ authenticate: vi.fn(), account: vi.fn(), dispatch: vi.fn(), query: vi.fn(), release: vi.fn() }));
vi.mock("../lib/poster-pos-notifications.js", async importOriginal => ({
  ...await importOriginal<any>(), authenticatePos: fixture.authenticate,
}));
vi.mock("../lib/poster-order-bridge.js", () => ({ bridgeAccount: fixture.account, dispatchPosterOrder: fixture.dispatch }));
import { guestSnapshot, acceptGuestOrder, pollGuestOrders } from "../lib/poster-cashier.js";

const context = { account: "venue", spotId: 1, tabletId: 2 };
const database = { query: fixture.query, connect: async () => ({ query: fixture.query, release: fixture.release }) };
let order: any, items: any[], config: any;
beforeEach(() => {
  vi.clearAllMocks();
  order = { id: 7, table_id: 56, table_number: "Будинок 1", status: "new_guest",
    opened_at: "2026-12-03T12:00:00Z", paid_amount: 0 };
  items = [{ id: 10, name: "Страва", quantity: 1, price: 50, status: "pending", requires_confirmation: true }];
  config = { enabled: true, activatedAt: "2026-12-03T11:00:00Z", spotId: 1, tabletId: 2, tableMap: { "56": 1 } };
  fixture.authenticate.mockResolvedValue({ orgId: 1 });
  fixture.account.mockImplementation(async () => ({ account: { accountId: "venue" }, config }));
  fixture.dispatch.mockResolvedValue({ status: "synced", message: "Передано" });
  fixture.query.mockImplementation(async (sql: string) => {
    if (sql.includes("SELECT o.*") || sql.includes("SELECT * FROM fb_orders")) return { rows: [order] };
    if (sql.includes("SELECT * FROM fb_order_items")) return { rows: items };
    if (sql.includes("UPDATE fb_order_items")) return { rows: [{ id: 10 }] };
    return { rows: [] };
  });
});
const accept = (patch: any = {}) => acceptGuestOrder(context, "credential", {
  orderId: 7, revision: guestSnapshot(order, items).revision, itemIds: [10], ...patch,
}, database as any);
describe("Poster cashier acceptance", () => {
  it("accepts exact reviewed rows and dispatches only after commit", async () => {
    fixture.dispatch.mockImplementation(async () => {
      expect(fixture.query.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
      return { message: "Передано" };
    });
    expect(await accept()).toMatchObject({ releasedCount: 1, posterManaged: true });
    expect(fixture.dispatch).toHaveBeenCalledWith(1, 7);
    const update = fixture.query.mock.calls.find(([sql]) => sql.includes("UPDATE fb_order_items"));
    expect(update?.[1]).toEqual([7, 1, [10]]);
    expect(fixture.release).toHaveBeenCalledOnce();
  });
  it("rejects a stale basket revision without dispatch", async () => {
    await expect(accept({ revision: "0".repeat(64) })).rejects.toThrow(/змінився/);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.query).toHaveBeenCalledWith("ROLLBACK");
  });
  it("rejects missing or extra item IDs rather than approve arrivals blindly", async () => {
    await expect(accept({ itemIds: [10, 11] })).rejects.toThrow(/змінився/);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it("rejects a paired but different register", async () => {
    config.tabletId = 3;
    await expect(accept()).rejects.toThrow(/не призначена/);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it("rejects disabled transfer even with a valid terminal session", async () => {
    config.enabled = false;
    await expect(accept()).rejects.toThrow(/вимкнено/);
    expect(await pollGuestOrders(context, "credential", database)).toEqual({ enabled: false, orders: [] });
  });
  it("does not accept old, unmapped, paid or uncertain orders", async () => {
    for (const patch of [{ opened_at: "2020-01-01" }, { table_id: 99 }, { paid_amount: 1 },
      { poster_sync: { pending: { method: "orders" } } }, { status: "billed" }]) {
      const before = { ...order }; Object.assign(order, patch);
      await expect(accept()).rejects.toThrow(/недоступний/);
      order = before;
    }
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it("changes the fingerprint on edits, preserving item notes", () => {
    const before = guestSnapshot(order, items).revision;
    items[0].notes = "Без солі";
    expect(guestSnapshot(order, items).revision).not.toBe(before);
    expect(guestSnapshot(order, items).items[0].notes).toBe("Без солі");
  });
  it("does not expose unrelated mapped service points in the cashier inbox", async () => {
    order.table_id = 999;
    expect(await pollGuestOrders(context, "credential", database)).toEqual({ enabled: true, orders: [] });
  });
});
