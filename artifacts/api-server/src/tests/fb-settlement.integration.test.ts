import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { checkCount, netAmount, paymentBreakdown, salesRows } from "../lib/fb-reporting.js";
import { mergeOrders, recordBookingPayment, refundOrder, settleOrder, splitOrder } from "../lib/fb-settlement.js";

// Runs on empty copies of the real table definitions in a throwaway schema.
describe.skipIf(process.env.FB_SETTLEMENT_DB_TEST !== "1")("money operations with real PostgreSQL transactions", () => {
  const schema = `test_settlement_${randomUUID().replaceAll("-", "")}`;
  const tables = ["fb_orders", "fb_order_items", "fb_items", "fb_excise_rates", "fb_tables", "cashbox_sessions", "bookings", "payments"];
  let pool: any, database: any;
  const sql = async (text: string, values?: any[]) => {
    const client = await database.connect();
    try { return await client.query(text, values); } finally { client.release(); }
  };
  const one = async (text: string) => (await sql(text)).rows[0];
  beforeAll(async () => {
    const { Pool } = createRequire(new URL("../../../../lib/db/package.json", import.meta.url))("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6, connectionTimeoutMillis: 3000 });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // LIKE copies columns and defaults but no foreign keys; serial defaults are replaced below.
    for (const t of tables) {
      await pool.query(`CREATE TABLE "${schema}".${t} (LIKE public.${t} INCLUDING DEFAULTS)`);
      await pool.query(`CREATE SEQUENCE "${schema}".${t}_seq START 1000`);
      await pool.query(`ALTER TABLE "${schema}".${t} ALTER COLUMN id SET DEFAULT nextval('"${schema}".${t}_seq')`);
    }
    // The booking test only needs the balance columns; relax the unrelated required ones.
    const required = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='bookings' AND is_nullable='NO' AND column_default IS NULL AND column_name<>'id'`, [schema]);
    for (const c of required.rows) await pool.query(`ALTER TABLE "${schema}".bookings ALTER COLUMN "${c.column_name}" DROP NOT NULL`);
    database = { connect: async () => {
      const client = await pool.connect(); await client.query(`SET search_path TO "${schema}", pg_catalog, public`);
      const release = client.release.bind(client);
      return { query: client.query.bind(client), release: () => { void client.query("RESET search_path").finally(release); } };
    }};
  }, 30_000);
  afterAll(async () => {
    if (!pool) return;
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); }
  });
  beforeEach(async () => {
    await sql(`TRUNCATE ${tables.map(t => `"${schema}".${t}`).join(",")}`);
    await sql(`INSERT INTO "${schema}".fb_orders(id,organization_id,status,total_amount,paid_amount,order_type) VALUES (1,1,'open',100,0,'dine_in'),(2,1,'open',50,0,'dine_in')`);
    await sql(`INSERT INTO "${schema}".fb_order_items(id,order_id,organization_id,name,price,quantity,total_price,status) VALUES (1,1,1,'A',60,1,60,'pending'),(2,1,1,'B',40,1,40,'pending'),(3,2,1,'C',50,1,50,'pending')`);
    await sql(`INSERT INTO "${schema}".fb_tables(id,organization_id,number,status,current_order_id) VALUES (5,1,'1','occupied',1)`);
    await sql(`INSERT INTO "${schema}".cashbox_sessions(id,organization_id,status,cash_in,cash_out,expected_balance) VALUES (1,1,'open',0,0,500),(2,1,'open',0,0,0)`);
  });
  const drawer = () => one(`SELECT SUM(cash_in)::numeric AS cash_in, SUM(cash_out)::numeric AS cash_out, SUM(expected_balance)::numeric AS balance FROM "${schema}".cashbox_sessions`);
  const cashPay = () => settleOrder(1, 1, { paymentMethod: "cash", paidAmount: 200 }, database);
  const outcomes = (r: PromiseSettledResult<unknown>[]) => r.map(x => x.status).sort();

  it("charges once when the pay button is pressed twice", async () => {
    expect(outcomes(await Promise.allSettled([cashPay(), cashPay()]))).toEqual(["fulfilled", "rejected"]);
    expect(Number((await drawer()).cash_in)).toBe(100);
    expect((await one(`SELECT status FROM "${schema}".fb_tables`)).status).toBe("free");
  });
  it("gives different receipt numbers to bills paid at the same moment", async () => {
    const [a, b] = await Promise.all([cashPay(), settleOrder(1, 2, { paymentMethod: "pos" }, database)]);
    expect(a.receiptNumber).not.toBe(b.receiptNumber);
  });
  it("refunds once and takes the cash out of one drawer", async () => {
    await cashPay();
    const refund = () => refundOrder(1, 1, "тест", database);
    expect(outcomes(await Promise.allSettled([refund(), refund()]))).toEqual(["fulfilled", "rejected"]);
    const d = await drawer();
    expect([Number(d.cash_out), Number(d.balance)]).toEqual([100, 500]);
  });
  it("does not refund cash without an open shift", async () => {
    await cashPay();
    await sql(`UPDATE "${schema}".cashbox_sessions SET status='closed'`);
    await expect(refundOrder(1, 1, "", database)).rejects.toMatchObject({ status: 409 });
    expect((await one(`SELECT notes FROM "${schema}".fb_orders WHERE id=1`)).notes).toBeNull();
  });
  it("does not touch another organization's bill", async () => {
    await expect(settleOrder(2, 1, {}, database)).rejects.toMatchObject({ status: 404 });
  });
  it("splits fully or not at all, and never a paid bill", async () => {
    await expect(splitOrder(1, 1, [1, 3], database)).rejects.toMatchObject({ status: 409 });
    expect(Number((await one(`SELECT COUNT(*) AS n FROM "${schema}".fb_orders`)).n)).toBe(2);
    await splitOrder(1, 1, [2], database);
    expect(Number((await one(`SELECT total_amount FROM "${schema}".fb_orders WHERE id=1`)).total_amount)).toBe(60);
    await settleOrder(1, 1, { paymentMethod: "pos" }, database);
    await expect(splitOrder(1, 1, [1], database)).rejects.toMatchObject({ status: 409 });
    await expect(mergeOrders(1, 1, 2, database)).rejects.toMatchObject({ status: 409 });
  });
  it("keeps the booking balance correct for simultaneous payments", async () => {
    await sql(`INSERT INTO "${schema}".bookings(id,total_amount,paid_amount,payment_status) VALUES (9,1000,0,'unpaid')`);
    await Promise.all([recordBookingPayment(9, 300, "cash", null, database), recordBookingPayment(9, 700, "card", null, database)]);
    expect(await one(`SELECT paid_amount::float AS paid, payment_status FROM "${schema}".bookings`)).toEqual({ paid: 1000, payment_status: "paid" });
  });
  it("reports net sales and money by method, matching the drawer after a refund", async () => {
    await settleOrder(1, 1, { discountAmount: 10, tipAmount: 5, payments: [{ method: "cash", amount: 50 }, { method: "card", amount: 45 }] }, database);
    await settleOrder(1, 2, { paymentMethod: "cash", paidAmount: 100 }, database);
    const report = async () => {
      const byMethod = (await sql(paymentBreakdown("o.organization_id = $1"), [1])).rows;
      const totals = await one(`SELECT ${checkCount()} AS checks, SUM(${netAmount()})::float AS revenue FROM "${schema}".fb_orders WHERE organization_id=1 AND ${salesRows()}`);
      return { ...totals, ...Object.fromEntries(byMethod.map((r: any) => [r.method, Number(r.amount)])) };
    };
    expect(await report()).toEqual({ checks: 2, revenue: 140, cash: 100, card: 45 });
    await refundOrder(1, 1, "", database);
    expect(await report()).toEqual({ checks: 2, revenue: 50, cash: 50, card: 0 });
    const d = await drawer();
    expect(Number(d.cash_in) - Number(d.cash_out)).toBe(50);
  });
});
