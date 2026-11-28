/**
 * POS money paths on a real PostgreSQL:
 * cancelling a dish recalculates the bill; a dish already in the kitchen needs
 * a reason and a manager; a paid bill can't be changed; two simultaneous
 * payments bill once; receipt numbers are sequential and unique; cancelled
 * dishes never reach the payment total.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import fbRouter from "../routes/fb.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";

const app = express();
app.use(express.json());
app.use("/api/fb", fbRouter);

const runId = randomUUID().slice(0, 8);
let orgId: number;
const tokens: Record<string, string> = {};
const as = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });

async function order(items: Array<{ name: string; price: number; qty?: number; status?: string }>) {
  const total = items.filter((i) => i.status !== "cancelled").reduce((s, i) => s + i.price * (i.qty ?? 1), 0);
  const o = await pool.query(
    `INSERT INTO fb_orders (organization_id, status, total_amount) VALUES ($1, 'open', $2) RETURNING id`, [orgId, total],
  );
  const ids: number[] = [];
  for (const i of items) {
    const r = await pool.query(
      `INSERT INTO fb_order_items (order_id, organization_id, name, price, quantity, total_price, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7::fb_item_status) RETURNING id`,
      [o.rows[0].id, orgId, i.name, i.price, i.qty ?? 1, i.price * (i.qty ?? 1), i.status ?? "pending"],
    );
    ids.push(r.rows[0].id);
  }
  return { id: o.rows[0].id as number, items: ids };
}
const totalOf = async (id: number) => Number((await pool.query(`SELECT total_amount FROM fb_orders WHERE id = $1`, [id])).rows[0].total_amount);

describe("POS cancel and pay (PostgreSQL)", () => {
  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    // Tables/columns that production creates outside the Drizzle schema.
    for (const stmt of [
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS payment_details JSONB`,
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS fiscal_status TEXT`,
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS fiscal_data JSONB`,
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS fiscal_receipt_id TEXT`,
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS fiscal_receipt_url TEXT`,
      `ALTER TABLE fb_orders ADD COLUMN IF NOT EXISTS fiscal_qr_url TEXT`,
      `CREATE TABLE IF NOT EXISTS fb_excise_rates (group_key TEXT, rate_per_liter NUMERIC)`,
      `CREATE TABLE IF NOT EXISTS restaurant_tables (id SERIAL PRIMARY KEY, organization_id INT, status TEXT, current_order_id INT, updated_at TIMESTAMPTZ)`,
      `CREATE TABLE IF NOT EXISTS cashbox_sessions (id SERIAL PRIMARY KEY, organization_id INT, status TEXT, legal_entity_id INT,
         cash_in NUMERIC DEFAULT 0, expected_balance NUMERIC DEFAULT 0)`,
    ]) await pool.query(stmt);
    const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`POS ${runId}`, `pos-${runId}`]);
    orgId = o.rows[0].id;
    for (const role of ["waiter", "cashier", "manager"]) {
      const u = await pool.query(
        `INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, $2, 'x', 'reception', $3) RETURNING id`,
        [`pos-${role}-${runId}@example.test`, role, orgId],
      );
      tokens[role] = signToken({ userId: u.rows[0].id, email: `pos-${role}`, role, organizationId: orgId, propertyId: null });
    }
  });

  it("cancelling a dish recalculates the order total", async () => {
    const o = await order([{ name: "Кава", price: 50, qty: 2 }, { name: "Торт", price: 120 }]);
    const r = await request(app).patch(`/api/fb/order-items/${o.items[1]}`).set(as("waiter")).send({ status: "cancelled" });
    expect(r.status).toBe(200);
    expect(Number(r.body.newTotal)).toBe(100);
    expect(await totalOf(o.id)).toBe(100);
    // Repeated cancel is a no-op.
    expect((await request(app).patch(`/api/fb/order-items/${o.items[1]}`).set(as("waiter")).send({ status: "cancelled" })).status).toBe(200);
    expect(await totalOf(o.id)).toBe(100);
  });

  it("a dish already in the kitchen needs a reason and a manager", async () => {
    const o = await order([{ name: "Стейк", price: 680, status: "cooking" }, { name: "Вода", price: 40 }]);
    const noReason = await request(app).patch(`/api/fb/order-items/${o.items[0]}`).set(as("waiter")).send({ status: "cancelled" });
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe("REASON_REQUIRED");
    const noManager = await request(app).patch(`/api/fb/order-items/${o.items[0]}`).set(as("waiter"))
      .send({ status: "cancelled", reason: "Гість передумав", managerPin: "1234" });
    expect(noManager.status).toBe(403);
    expect(noManager.body.code).toBe("MANAGER_APPROVAL_REQUIRED");
    const ok = await request(app).patch(`/api/fb/order-items/${o.items[0]}`).set(as("manager"))
      .send({ status: "cancelled", reason: "Гість передумав" });
    expect(ok.status).toBe(200);
    expect(await totalOf(o.id)).toBe(40);
    const row = await pool.query(`SELECT cancel_reason, cancelled_at, cancel_approved_by FROM fb_order_items WHERE id = $1`, [o.items[0]]);
    expect(row.rows[0].cancel_reason).toBe("Гість передумав");
    expect(row.rows[0].cancel_approved_by).not.toBeNull();
    // A cancelled dish can't be sent back to the kitchen.
    expect((await request(app).patch(`/api/fb/order-items/${o.items[0]}`).set(as("waiter")).send({ status: "cooking" })).status).toBe(409);
  });

  it("two simultaneous payments bill once; receipt numbers are unique and sequential", async () => {
    const a = await order([{ name: "Борщ", price: 220 }, { name: "Пиріг", price: 90, status: "cancelled" }]);
    // Stale header that still includes the cancelled dish.
    await pool.query(`UPDATE fb_orders SET total_amount = 310 WHERE id = $1`, [a.id]);
    const [p1, p2] = await Promise.all([
      request(app).post(`/api/fb/orders/${a.id}/pay`).set(as("cashier")).send({ paymentMethod: "card" }),
      request(app).post(`/api/fb/orders/${a.id}/pay`).set(as("cashier")).send({ paymentMethod: "card" }),
    ]);
    expect([p1.status, p2.status].sort()).toEqual([200, 409]);
    const paid = p1.status === 200 ? p1 : p2;
    expect(Number(paid.body.order.paid_amount)).toBe(220);
    expect(Number(paid.body.order.total_amount)).toBe(220);

    const b = await order([{ name: "Чай", price: 45 }]);
    const pb = await request(app).post(`/api/fb/orders/${b.id}/pay`).set(as("cashier")).send({ paymentMethod: "cash" });
    expect(pb.status).toBe(200);
    const seq = (n: string) => Number(n.split("-").pop());
    expect(seq(pb.body.receiptNumber)).toBe(seq(paid.body.receiptNumber) + 1);

    // A paid bill can't be changed.
    const late = await request(app).patch(`/api/fb/order-items/${b.items[0]}`).set(as("manager")).send({ status: "cancelled", reason: "x" });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("ORDER_CLOSED");
  });

  it("printer subnet scan endpoint is gone", async () => {
    const r = await request(app).get("/api/fb/printers/scan?subnet=10.0.0").set(as("manager"));
    expect(r.status).toBe(404);
  });
});
