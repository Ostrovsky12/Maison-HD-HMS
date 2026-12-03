import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), fetch: vi.fn() }));
vi.mock("@workspace/db", () => ({ pool: { connect: async () => ({ query: fixture.query, release: fixture.release }), query: fixture.query } }));
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn() } }));
import { bridgePlan, assertRemoteUnchanged, dispatchPosterOrder } from "../lib/poster-order-bridge.js";
import { logger } from "../lib/logger.js";

const config = { enabled: true, spotId: 1, tabletId: 2, waiterId: 3, tableMap: { "10": 20 }, productMap: { "100": 200 } };
const item = { item_id: 100, name: "Soup", price: "50.00", quantity: 2, status: "pending", sent_at: "2026-11-08T10:00:00Z" };
let order: any;
let items: any[];
let writes: string[];
let loseCreateResponse: boolean;
let remotelyEdited: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  delete (config as any).creationMethod;
  order = { id: 5, table_id: 10, status: "open", paid_amount: 0, guest_count: 2, poster_sync: null };
  items = [{ ...item }]; writes = []; loseCreateResponse = false; remotelyEdited = false;
  fixture.query.mockImplementation(async (q: string, values: any[] = []) => {
    if (q.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (q.includes("pg_advisory_unlock")) return { rows: [{}] };
    if (q.startsWith("SELECT enabled_modules")) return { rows: [{ enabled_modules: { posterConfig: { apiKey: "fake-provider-token", orderBridge: config } } }] };
    if (q.startsWith("SELECT * FROM fb_orders")) return { rows: [{ ...order }] };
    if (q.startsWith("SELECT * FROM fb_order_items")) return { rows: items };
    if (q.startsWith("UPDATE fb_orders SET poster_sync")) {
      order.poster_sync = JSON.parse(values[2]); return { rows: [{ id: 5 }] };
    }
    throw new Error("Unexpected test query");
  });
  fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
    const method = url.pathname.replace("/api/", "");
    let response: any;
    if (opts.method === "POST") {
      writes.push(method);
      if (method === "transactions.createTransaction") {
        if (loseCreateResponse) throw new Error("Network lost after accepting request");
        response = { transaction_id: 500 };
      } else if (method === "transactions.addTransactionProduct") response = { transaction_product: 111 };
      else response = { err_code: 0 };
    } else if (method === "menu.getProducts") response = [{ product_id: 200, price: { "1": "5000" } }];
    else if (method === "dash.getTransaction") response = [{
      transaction_id: 500, spot_id: 1, table_id: 20, status: 1,
      transaction_comment: order.poster_sync.comment,
      products: Object.entries(order.poster_sync.quantities || {}).map(([id, n]) =>
        ({ product_id: id, modification_id: 0, product_price: "5000", num: remotelyEdited ? 8 : n })),
    }];
    else throw new Error("Unexpected test request");
    return new Response(JSON.stringify({ response }));
  });
  vi.stubGlobal("fetch", fixture.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("Poster open-order dispatch", () => {
  it("uses JSON /orders without payments or invented clients and verifies its ID before mutation", async () => {
    (config as any).creationMethod = "orders";
    const previous = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (url.pathname === "/api/orders") {
        expect(opts.headers).toEqual({ "Content-Type": "application/json" });
        const body = JSON.parse(String(opts.body));
        expect(body).toMatchObject({ tableId: 20, autoAccept: true, products: [{ id: 200, count: 2, price: 50 }] });
        expect(body.payments).toBeUndefined();
        expect(body.client).toBeUndefined();
        writes.push("orders");
        return new Response(JSON.stringify({ response: { id: 500, status: 1 } }));
      }
      return previous(url, opts);
    });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "synced", remoteOrderId: 500 });
    expect(writes).toEqual(["orders"]);
  });
  it("does not replay a JSON create when its response is lost", async () => {
    (config as any).creationMethod = "orders";
    const previous = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (url.pathname === "/api/orders") { writes.push("orders"); throw new Error("Lost response"); }
      return previous(url, opts);
    });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "review" });
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual(["orders"]);
  });
  it("does not export a staff draft before explicit dispatch", async () => {
    delete items[0].sent_at;
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual([]);
    expect(fixture.fetch).not.toHaveBeenCalled();
  });
  it("does not export a later staff addition until it is released", async () => {
    await dispatchPosterOrder(39, 5); writes = [];
    items.push({ ...item, quantity: 3, sent_at: null });
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual([]);
    expect(order.poster_sync.quantities["200"]).toBe(2);
    items[1].sent_at = new Date().toISOString();
    await dispatchPosterOrder(39, 5);
    expect(order.poster_sync.quantities["200"]).toBe(5);
  });
  it("never contacts Poster for a QR basket awaiting waiter approval", async () => {
    order.status = "new_guest";
    items[0].requires_confirmation = true;
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "awaiting_confirmation" });
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
  it("also blocks a legacy unconfirmed new_guest basket", async () => {
    order.status = "new_guest";
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "awaiting_confirmation" });
    expect(fixture.fetch).not.toHaveBeenCalled();
  });
  it("keeps unapproved additions out of the existing Poster bill, then exports them exactly once", async () => {
    await dispatchPosterOrder(39, 5); writes = [];
    items.push({ ...item, quantity: 3, requires_confirmation: true, confirmed_at: null });
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual([]); expect(order.poster_sync.quantities["200"]).toBe(2);
    items[1].confirmed_at = new Date().toISOString();
    await dispatchPosterOrder(39, 5);
    expect(order.poster_sync.quantities["200"]).toBe(5);
    expect(writes).toEqual(["transactions.changeTransactionProductCount"]);
    writes = []; await dispatchPosterOrder(39, 5); expect(writes).toEqual([]);
  });
  it("does not block approved dishes because a pending guest addition has an unmapped product", async () => {
    items.push({ ...item, item_id: 999, requires_confirmation: true, confirmed_at: null });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "synced", quantities: { "200": 2 } });
  });
  it("creates one remote bill and subsequent waiter/QR additions use the same bill", async () => {
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "synced", remoteOrderId: 500, quantities: { "200": 2 } });
    expect(writes).toEqual(["transactions.createTransaction", "transactions.changeComment", "transactions.addTransactionProduct", "transactions.changeTransactionProductCount"]);
    writes = [];
    items[0].quantity = 3;
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "synced", remoteOrderId: 500, quantities: { "200": 3 } });
    expect(writes).toEqual(["transactions.changeTransactionProductCount"]);
    writes = [];
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual([]);
  });
  it("durably holds an uncertain create and never creates a duplicate on retry", async () => {
    loseCreateResponse = true;
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "review", pending: { method: "transactions.createTransaction" } });
    loseCreateResponse = false;
    await dispatchPosterOrder(39, 5);
    expect(writes.filter(x => x === "transactions.createTransaction")).toHaveLength(1);
    expect(order.poster_sync.status).toBe("review");
  });
  it("does not overwrite changes made on the register", async () => {
    await dispatchPosterOrder(39, 5); writes = [];
    remotelyEdited = true; items[0].quantity = 4;
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "blocked" });
    expect(writes).toEqual([]);
  });
  it("refuses cancellations/decreases after export rather than silently dropping dishes", async () => {
    await dispatchPosterOrder(39, 5); writes = [];
    items[0].status = "cancelled";
    // An all-empty cancelled cart is not exported; non-empty decreases are blocked.
    items.push({ ...item, quantity: 1 });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "blocked" });
    expect(writes).toEqual([]);
  });
  it("blocks unmapped products before creating a bill", async () => {
    items[0].item_id = 999;
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "blocked" });
    expect(writes).toEqual([]);
  });
  it("blocks price divergence before creating a bill", async () => {
    items[0].price = "70";
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "blocked" });
    expect(writes).toEqual([]);
  });
  it("does not close or fiscalize any bill", async () => {
    await dispatchPosterOrder(39, 5);
    expect(writes.some(m => /close|fiscal|pay|print/i.test(m))).toBe(false);
  });
  it("persists explicit rejection diagnostics and logs no provider payload or credentials", async () => {
    const normalFetch = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (opts.method === "POST") return new Response(JSON.stringify({ error: { code: 20, message: "fake-provider-token" } }));
      return normalFetch(url, opts);
    });
    const failed = await dispatchPosterOrder(39, 5);
    expect(failed).toMatchObject({ status: "blocked", diagnostic: { operation: "transactions.createTransaction", providerCode: 20, outcome: "rejected" } });
    expect(failed.pending).toBeUndefined();
    expect(order.poster_sync.diagnostic.providerCode).toBe(20);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("fake-provider-token");
    expect(logger.warn).toHaveBeenCalled();
  });
  it("retains timeout diagnostics and never replays the uncertain write", async () => {
    loseCreateResponse = true;
    const failed = await dispatchPosterOrder(39, 5);
    expect(failed).toMatchObject({ status: "review", diagnostic: { operation: "transactions.createTransaction", outcome: "uncertain" } });
    expect(order.poster_sync.pending.method).toBe("transactions.createTransaction");
    await dispatchPosterOrder(39, 5);
    expect(writes).toEqual(["transactions.createTransaction"]);
    expect(order.poster_sync.diagnostic.outcome).toBe("uncertain");
  });
  it("does not accept a malformed create acknowledgement or clear its pending hold", async () => {
    const normalFetch = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (opts.method === "POST") { writes.push("transactions.createTransaction"); return new Response(JSON.stringify({ response: {} })); }
      return normalFetch(url, opts);
    });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "review", diagnostic: { operation: "transactions.createTransaction", outcome: "uncertain" } });
    await dispatchPosterOrder(39, 5);
    expect(writes).toHaveLength(1);
  });
  it("does not replay on HTTP failure and clears stale diagnostics only after a successful explicit attempt", async () => {
    const normalFetch = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (opts.method === "POST") { writes.push("transactions.createTransaction"); return new Response("unavailable", { status: 503 }); }
      return normalFetch(url, opts);
    });
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "review", diagnostic: { httpStatus: 503, outcome: "uncertain" } });
    await dispatchPosterOrder(39, 5); expect(writes).toHaveLength(1);
    // Separate, explicitly rejected (not uncertain) historical state.
    order.poster_sync = { status: "blocked", quantities: {}, diagnostic: { outcome: "rejected", providerCode: 20 } };
    fixture.fetch.mockImplementation(normalFetch);
    expect(await dispatchPosterOrder(39, 5)).toMatchObject({ status: "synced" });
    expect(order.poster_sync.diagnostic).toBeUndefined();
  });
});

describe("Poster mapping preflight", () => {
  it("requires explicit table mappings, even if numbers happen to match", () => {
    expect(() => bridgePlan(order, [item], { ...config, tableMap: {} })).toThrow();
  });
  it("never strips guest modifiers to send an incorrect dish", () => {
    expect(() => bridgePlan(order, [{ ...item, modifiers: [{ optionId: 10 }] }], config)).toThrow(/модифікаторами/);
  });
  it("groups repeated lines for the same mapped Poster product", () => {
    expect(bridgePlan(order, [item, { ...item, quantity: 1 }], config).quantities).toEqual({ "200": 3 });
  });
  it("rejects a closed or wrong-location remote bill", () => {
    expect(() => assertRemoteUnchanged({ transaction_id: 500, spot_id: 99, table_id: 20, status: 1, products: [] },
      { status: "synced", remoteOrderId: 500, tableId: 20 }, config)).toThrow();
    expect(() => assertRemoteUnchanged({ transaction_id: 500, spot_id: 1, table_id: 20, status: 2, products: [] },
      { status: "synced", remoteOrderId: 500, tableId: 20 }, config)).toThrow(/закрито/);
  });
});
