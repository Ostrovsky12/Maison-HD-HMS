/**
 * Pilot blockers on a real PostgreSQL: booking invoice save (no 500, no
 * overwrite of paid invoices, sequential numbers), VAT by seller status and
 * unit type, act ↔ invoice link without duplicates, automatic act on checkout.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import bookingsRouter from "../routes/bookings.js";
import accountingRouter from "../routes/accounting.js";
import invoicesRouter from "../routes/invoices.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";

const app = express();
app.use(express.json());
app.use("/api/bookings", bookingsRouter);
app.use("/api/accounting", accountingRouter);
app.use("/api/invoices", invoicesRouter);

const runId = randomUUID().slice(0, 8);
let orgId: number;
let userId: number;
let token: string;
let tovId: number;
let fopId: number;
let hotelBookingId: number;
let spaBookingId: number;
const year = new Date().getFullYear();

async function makeBooking(propertyId: number, unitName: string, checkIn: string, checkOut: string, total: number) {
  const u = await pool.query(`INSERT INTO units (property_id, name, category) VALUES ($1, $2, 'std') RETURNING id`, [propertyId, unitName]);
  const b = await pool.query(
    `INSERT INTO bookings (unit_id, check_in, check_out, status, total_amount, paid_amount, adults, organization_id, first_name, last_name)
     VALUES ($1, $2, $3, 'checked_in', $4, 0, 2, $5, 'Іван', 'Тест') RETURNING id`,
    [u.rows[0].id, checkIn, checkOut, total, orgId],
  );
  return b.rows[0].id as number;
}

const items = (total: number, vatRate: number) => [{ description: "Проживання", qty: 1, unit: "ніч", price: total, vatRate, amount: total }];

describe("pilot invoices, VAT and acts (PostgreSQL)", () => {
  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`Pilot ${runId}`, `pilot-inv-${runId}`]);
    orgId = o.rows[0].id;
    const u = await pool.query(
      `INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, 'Owner', 'x', 'owner', $2) RETURNING id`,
      [`pilot-inv-${runId}@example.test`, orgId],
    );
    userId = u.rows[0].id;
    token = signToken({ userId, email: `pilot-inv-${runId}@example.test`, role: "owner", organizationId: orgId, propertyId: null });
    const le = await pool.query(
      `INSERT INTO legal_entities (organization_id, name, type, is_vat_payer, vat_number, ipn, director, is_default)
       VALUES ($1, 'ТОВ Платник', 'tov', true, '123456789', '1234567890', 'Директор Д.', true),
              ($1, 'ФОП Неплатник', 'fop', false, NULL, '3050508578', NULL, false)
       RETURNING id`,
      [orgId],
    );
    [tovId, fopId] = le.rows.map((r) => r.id);
    const hotel = await pool.query(`INSERT INTO properties (organization_id, name, type) VALUES ($1, 'Готель', 'hotel') RETURNING id`, [orgId]);
    const spa = await pool.query(`INSERT INTO properties (organization_id, name, type) VALUES ($1, 'SPA', 'spa') RETURNING id`, [orgId]);
    hotelBookingId = await makeBooking(hotel.rows[0].id, `Номер ${runId}`, "2026-11-01", "2026-11-03", 3000);
    spaBookingId = await makeBooking(spa.rows[0].id, `Сауна ${runId}`, "2026-11-05", "2026-11-05", 1200);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM document_items WHERE document_id IN (SELECT id FROM accounting_documents WHERE organization_id = $1)`, [orgId]);
    await pool.query(`DELETE FROM accounting_documents WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM counterparties WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM invoices WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM document_counters WHERE organization_id = $1`, [orgId]);
  });

  it("builds VAT lines from the seller's VAT status and the unit type", async () => {
    const tov = await request(app).get(`/api/bookings/${hotelBookingId}/invoice?legalEntityId=${tovId}`).set("Authorization", `Bearer ${token}`);
    expect(tov.status).toBe(200);
    expect(tov.body.items[0]).toMatchObject({ vatRate: 7 });
    expect(tov.body.seller).toMatchObject({ isVatPayer: true, vatNumber: "123456789", directorName: "Директор Д." });

    const spa = await request(app).get(`/api/bookings/${spaBookingId}/invoice?legalEntityId=${tovId}`).set("Authorization", `Bearer ${token}`);
    expect(spa.body.items[0]).toMatchObject({ vatRate: 20 });

    const fop = await request(app).get(`/api/bookings/${hotelBookingId}/invoice?legalEntityId=${fopId}`).set("Authorization", `Bearer ${token}`);
    expect(fop.body.items.every((i: any) => i.vatRate === 0 && i.vatExempt === true)).toBe(true);
    expect(fop.body.seller).toMatchObject({ isVatPayer: false, taxCode: "3050508578" });
  });

  it("saves with a note (no 500), keeps number/status on re-save and locks paid invoices", async () => {
    const first = await request(app).post(`/api/bookings/${hotelBookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ legalEntityId: tovId, note: "Оплата до заїзду", buyer: { name: "Тест Іван" }, items: items(3000, 7) });
    expect(first.status).toBe(201);
    expect(first.body.invoiceNumber).toMatch(new RegExp(`^Р-${year}-\\d{4}$`));

    const again = await request(app).post(`/api/bookings/${hotelBookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ invoiceId: first.body.id, legalEntityId: tovId, buyer: { name: "Тест Іван" }, items: items(3100, 7) });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, invoiceNumber: first.body.invoiceNumber, status: "pending" });
    const stored = await pool.query(`SELECT notes, amount, tax_amount FROM invoices WHERE id = $1`, [first.body.id]);
    expect(Number(stored.rows[0].amount)).toBe(3100);
    expect(Number(stored.rows[0].tax_amount)).toBeCloseTo(202.80, 2);

    await pool.query(`UPDATE invoices SET status = 'paid', paid_amount = amount WHERE id = $1`, [first.body.id]);
    const locked = await request(app).post(`/api/bookings/${hotelBookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ legalEntityId: tovId, buyer: { name: "Тест" }, items: items(1, 7) });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe("INVOICE_LOCKED");
    const unchanged = await pool.query(`SELECT status, amount FROM invoices WHERE id = $1`, [first.body.id]);
    expect(unchanged.rows[0]).toMatchObject({ status: "paid" });
    expect(Number(unchanged.rows[0].amount)).toBe(3100);

    const put = await request(app).put(`/api/invoices/${first.body.id}`).set("Authorization", `Bearer ${token}`).send({ status: "pending" });
    expect(put.status).toBe(409);
    const del = await request(app).delete(`/api/invoices/${first.body.id}`).set("Authorization", `Bearer ${token}`);
    expect(del.status).toBe(409);

    const extra = await request(app).post(`/api/bookings/${hotelBookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ asNew: true, legalEntityId: tovId, buyer: { name: "Тест" }, items: items(500, 20) });
    expect(extra.status).toBe(201);
    expect(extra.body.id).not.toBe(first.body.id);
    const n1 = Number(first.body.invoiceNumber.split("-")[2]);
    const n2 = Number(extra.body.invoiceNumber.split("-")[2]);
    expect(n2).toBe(n1 + 1);
  });

  it("creates one act per invoice, linked, dated by checkout, even with concurrent clicks", async () => {
    const inv = await pool.query(`SELECT id FROM invoices WHERE organization_id = $1 AND status = 'paid' LIMIT 1`, [orgId]);
    const invoiceId = inv.rows[0].id;
    const [a, b] = await Promise.all([
      request(app).post(`/api/accounting/documents/from-invoice/${invoiceId}`).set("Authorization", `Bearer ${token}`).send({}),
      request(app).post(`/api/accounting/documents/from-invoice/${invoiceId}`).set("Authorization", `Bearer ${token}`).send({}),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const ok = a.status === 200 ? a : b;
    expect(ok.body.document).toMatchObject({ sourceInvoiceId: invoiceId, sourceInvoiceKind: "booking_invoice" });
    expect(ok.body.document.docDate).toBe("2026-11-03");
    expect(ok.body.items[0].vatRate).toBe("7");
    const acts = await pool.query(`SELECT COUNT(*)::int AS n FROM accounting_documents WHERE organization_id = $1 AND doc_type = 'act'`, [orgId]);
    expect(acts.rows[0].n).toBe(1);

    // An invoice with an act is locked even if unpaid.
    await pool.query(`UPDATE invoices SET status = 'pending', paid_amount = 0 WHERE id = $1`, [invoiceId]);
    const put = await request(app).put(`/api/invoices/${invoiceId}`).set("Authorization", `Bearer ${token}`).send({ items: items(10, 7) });
    expect(put.status).toBe(409);
  });

  it("acts for a non-VAT seller are 'без ПДВ' (exempt), not 0%", async () => {
    const saved = await request(app).post(`/api/bookings/${spaBookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ legalEntityId: fopId, buyer: { name: "Гість" }, items: [{ description: "Сауна", qty: 1, unit: "сеанс", price: 1200, vatRate: 0, vatExempt: true, amount: 1200 }] });
    expect(saved.status).toBe(201);
    const act = await request(app).post(`/api/accounting/documents/from-invoice/${saved.body.id}`).set("Authorization", `Bearer ${token}`).send({});
    expect(act.status).toBe(200);
    expect(act.body.items.map((i: any) => i.vatRate)).toEqual(["exempt"]);
    expect(Number(act.body.document.vatAmount)).toBe(0);
  });

  it("forms an act automatically on checkout only when enabled", async () => {
    const hotel = await pool.query(`SELECT id FROM properties WHERE organization_id = $1 AND type = 'hotel' LIMIT 1`, [orgId]);
    const bookingId = await makeBooking(hotel.rows[0].id, `Номер2 ${runId}`, "2026-11-10", "2026-11-12", 2000);
    await request(app).post(`/api/bookings/${bookingId}/invoice`).set("Authorization", `Bearer ${token}`)
      .send({ legalEntityId: tovId, buyer: { name: "Гість" }, items: items(2000, 7) }).expect(201);

    const settings = await request(app).put(`/api/accounting/settings/documents`).set("Authorization", `Bearer ${token}`).send({ autoActOnCheckout: true });
    expect(settings.body).toEqual({ autoActOnCheckout: true });

    const out = await request(app).post(`/api/bookings/${bookingId}/checkout`).set("Authorization", `Bearer ${token}`).send({});
    expect(out.status).toBe(200);
    expect(out.body.autoAct.status).toBe("created");
    const act = await pool.query(`SELECT doc_date, total_amount FROM accounting_documents WHERE id = $1`, [out.body.autoAct.actId]);
    expect(Number(act.rows[0].total_amount)).toBe(2000);
  });
});
