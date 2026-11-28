import { randomUUID } from "node:crypto";
import express from "express";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Private schema per run; see prro-concurrency.integration.ts.
const isolation = vi.hoisted(() => {
  const schema = `prro_engine_${process.pid}_${Math.random().toString(36).slice(2)}`;
  const previousOptions = process.env.PGOPTIONS;
  process.env.PGOPTIONS = `-c search_path=${schema},pg_catalog`;
  process.env.PRRO_MODE = "mock";
  return { schema, previousOptions };
});

import { pool } from "@workspace/db";
import prroRouter from "../routes/prro.js";
import { signToken } from "../lib/auth.js";
import { mockFiscalServer } from "../services/dps-fiscal-server-mock.js";
import {
  closeShift, openShift, serviceCash, setFiscalTransportForTests, stornoLastCheck, submitDocument, syncOffline, xReport,
} from "../services/prro-engine.js";
import { orchestrateFiscalization } from "../services/prro-orchestrator.js";
import { refundFiscalSales } from "../services/prro-refund.js";
import { decodePrroXml, xmlTag } from "../services/prro-xml.js";
import { provisionPaymentFixture } from "./helpers/payment-postgres-fixture.js";
import { vi } from "vitest";

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: "-c search_path=pg_catalog" });
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.id = randomUUID(); next(); });
app.use("/prro", prroRouter);

let org: number;
let owner: number;
let hotel: number;
let cafe: number;
let hotelRegister: number;
let cafeRegister: number;
let token: string;

const doc = async (id: number) => (await pool.query("SELECT * FROM fiscal_documents WHERE id=$1", [id])).rows[0];
const register = async (id: number) => (await pool.query("SELECT * FROM prro_registers WHERE id=$1", [id])).rows[0];

async function sale(items: any[], options: Record<string, unknown> = {}) {
  const key = randomUUID();
  const result = await orchestrateFiscalization({
    organizationId: org, sourceType: "fb_order", sourceId: key, idempotencyKey: key,
    paymentChannel: "cash", items, ...options,
  } as any);
  const submitted = [];
  for (const document of result.documents) submitted.push(await submitDocument(org, document.id));
  return { key, documents: submitted };
}

describe("software PRRO engine against the DPS fiscal-server emulator", () => {
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA "${isolation.schema}"`);
    expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe(isolation.schema);
    await provisionPaymentFixture(pool);
    setFiscalTransportForTests(mockFiscalServer);
    mockFiscalServer.reset();
    org = (await pool.query("INSERT INTO organizations(name,slug) VALUES ('PRRO engine',$1) RETURNING id", [randomUUID()])).rows[0].id;
    owner = (await pool.query(
      `INSERT INTO users(email,name,password_hash,role,organization_id) VALUES ($1,'Іваненко Іван','x','owner',$2) RETURNING id`,
      [`${randomUUID()}@example.test`, org],
    )).rows[0].id;
    token = signToken({ userId: owner, organizationId: org, propertyId: null, role: "owner", email: "owner@example.test" });
    [hotel, cafe] = (await pool.query(
      `INSERT INTO legal_entities(organization_id,name,edrpou,address)
       VALUES ($1,'ТОВ «Готель»','12345678','Київ, вул. Тестова, 1'),($1,'ФОП Кавун','1234567890','Київ, вул. Тестова, 1') RETURNING id`, [org],
    )).rows.map(row => row.id);
    hotelRegister = (await pool.query(
      `INSERT INTO prro_registers(organization_id,legal_entity_id,name,device_id,fiscal_number,cash_desk_number,status,
         vat_payer,vat_number,offline_allowed,location_name)
       VALUES ($1,$2,'Рецепція','reception-1','4000000001','1','registered',true,'123456789012',true,'Готель') RETURNING id`, [org, hotel],
    )).rows[0].id;
    cafeRegister = (await pool.query(
      `INSERT INTO prro_registers(organization_id,legal_entity_id,name,device_id,fiscal_number,cash_desk_number,status)
       VALUES ($1,$2,'Кафе','cafe-1','4000000002','2','registered') RETURNING id`, [org, cafe],
    )).rows[0].id;
  }, 60_000);

  afterAll(async () => {
    setFiscalTransportForTests(null);
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${isolation.schema}" CASCADE`);
    } finally {
      await admin.end();
      if (isolation.previousOptions === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = isolation.previousOptions;
    }
  });

  it("opens shifts on both sellers' registers with continuous local numbering and offline credentials", async () => {
    const opened = await openShift({ organizationId: org, registerId: hotelRegister, signerKeyId: "hotel-kep", userId: owner });
    expect(opened.shift.status).toBe("open");
    expect(opened.document.status).toBe("fiscalized");
    const open = await doc(opened.document.id);
    expect(open).toMatchObject({ status: "fiscalized", local_number: 1, testing: true, document_type: "open_shift" });
    expect(xmlTag(open.xml_payload, "DOCTYPE")).toBe("100");
    expect(xmlTag(open.xml_payload, "CASHIER")).toBe("Іваненко Іван");
    const reg = await register(hotelRegister);
    expect(reg).toMatchObject({ next_local_number: 2, mode: "online" });
    expect(reg.offline_session_id).toMatch(/^\d+$/);
    expect(reg.offline_seed).toMatch(/^\d+$/);
    await openShift({ organizationId: org, registerId: cafeRegister, signerKeyId: "cafe-kep", userId: owner });
    await expect(openShift({ organizationId: org, registerId: cafeRegister, signerKeyId: "cafe-kep" })).rejects.toThrow("активна зміна");
  });

  it("fiscalizes a mixed-seller sale: real quantities, VAT only for the VAT payer, split cash/card", async () => {
    const { documents } = await sale([
      { name: "Проживання (2 ночі)", quantity: 2, unitPrice: 1500, amount: 3000, legalEntityId: hotel, metadata: { category: "accommodation" } },
      { name: "Мінібар вода", quantity: 3, unitPrice: 40, amount: 120, legalEntityId: hotel, vatRate: "20" },
      { name: "Капучино", quantity: 2, unitPrice: 75, amount: 150, legalEntityId: cafe },
    ], { payments: [{ channel: "cash", amount: 270 }, { channel: "pos_card", amount: 3000 }] });
    expect(documents).toHaveLength(2);
    const hotelDoc = await doc(documents.find(d => d.legalEntityId === hotel || d.legal_entity_id === hotel)!.id);
    const cafeDoc = await doc(documents.find(d => d.legalEntityId === cafe || d.legal_entity_id === cafe)!.id);
    expect(hotelDoc).toMatchObject({ status: "fiscalized", local_number: 2 });
    expect(cafeDoc).toMatchObject({ status: "fiscalized", local_number: 2 });
    expect(hotelDoc.xml_payload).toContain("<AMOUNT>2.000</AMOUNT><PRICE>1500.00</PRICE><LETTERS>Б</LETTERS><COST>3000.00</COST>");
    expect(hotelDoc.xml_payload).toContain("<AMOUNT>3.000</AMOUNT><PRICE>40.00</PRICE><LETTERS>А</LETTERS><COST>120.00</COST>");
    expect(hotelDoc.xml_payload).toContain("<IPN>123456789012</IPN>");
    expect(hotelDoc.fiscal_content.taxes).toEqual([
      expect.objectContaining({ letter: "А", percent: 20, turnover: 120, sum: 20 }),
      expect.objectContaining({ letter: "Б", percent: 7, turnover: 3000, sum: 196.26 }),
    ]);
    expect(cafeDoc.xml_payload).not.toContain("<CHECKTAX>");
    expect(cafeDoc.xml_payload).not.toContain("<LETTERS>");
    expect(cafeDoc.xml_payload).toContain("<AMOUNT>2.000</AMOUNT><PRICE>75.00</PRICE>");
    const pays = [...hotelDoc.fiscal_content.payments, ...cafeDoc.fiscal_content.payments];
    expect(pays.filter((p: any) => p.code === 0).reduce((s: number, p: any) => s + p.sum * 100, 0)).toBe(27000);
    expect(hotelDoc.fiscal_number).toMatch(/^\d+$/);
    expect(hotelDoc.previous_hash).toBe((await pool.query("SELECT signed_hash FROM fiscal_documents WHERE register_id=$1 AND local_number=1", [hotelRegister])).rows[0].signed_hash);
  });

  it("records service deposit and issue, and refuses to issue more cash than the drawer holds", async () => {
    const deposit = await serviceCash({ organizationId: org, registerId: hotelRegister, kind: "service_deposit", amount: 500, idempotencyKey: randomUUID() });
    expect(await doc(deposit.id)).toMatchObject({ status: "fiscalized", local_number: 3 });
    expect(xmlTag(deposit.xmlPayload!, "DOCSUBTYPE")).toBe("2");
    await expect(serviceCash({ organizationId: org, registerId: hotelRegister, kind: "service_issue", amount: 100000, idempotencyKey: randomUUID() }))
      .rejects.toThrow("перевищує готівку");
    const issue = await serviceCash({ organizationId: org, registerId: hotelRegister, kind: "service_issue", amount: 200, idempotencyKey: randomUUID() });
    expect(xmlTag(issue.xmlPayload!, "DOCSUBTYPE")).toBe("4");
    expect(issue.localNumber).toBe(4);
  });

  it("goes offline when the server is unreachable and delivers the session in a signed package", async () => {
    mockFiscalServer.failNext("not_sent");
    const first = (await sale([{ name: "Сніданок", quantity: 1, unitPrice: 300, amount: 300, legalEntityId: hotel, vatRate: "20" }])).documents[0];
    const firstRow = await doc(first.id);
    expect(firstRow).toMatchObject({ status: "fiscalized", offline: true, local_number: 6, delivered_at: null });
    const reg = await register(hotelRegister);
    expect(reg.mode).toBe("offline");
    expect(firstRow.fiscal_number).toBe(`${reg.offline_session_id}.2.${firstRow.fiscal_number.split(".")[2]}`);
    expect(xmlTag(firstRow.xml_payload, "OFFLINE")).toBe("true");
    expect(xmlTag(firstRow.xml_payload, "PREVDOCHASH")).toBeUndefined();
    const begin = (await pool.query("SELECT * FROM fiscal_documents WHERE register_id=$1 AND document_type='offline_begin'", [hotelRegister])).rows[0];
    expect(begin).toMatchObject({ local_number: 5, offline: true });

    const second = (await sale([{ name: "Вечеря", quantity: 2, unitPrice: 450, amount: 900, legalEntityId: hotel, vatRate: "20" }])).documents[0];
    const secondRow = await doc(second.id);
    expect(secondRow).toMatchObject({ offline: true, local_number: 7, prev_doc_hash: firstRow.signed_hash });
    expect(xmlTag(secondRow.xml_payload, "PREVDOCHASH")).toBe(firstRow.signed_hash);

    const sync = await syncOffline(org, hotelRegister);
    expect(sync).toEqual({ mode: "online", delivered: 4 });
    const after = await register(hotelRegister);
    expect(after).toMatchObject({ mode: "online", next_local_number: 9, offline_next_number: 1 });
    expect(after.offline_session_id).not.toBe(reg.offline_session_id);
    expect((await doc(second.id)).delivered_at).toBeInstanceOf(Date);
    const packaged = mockFiscalServer.received.filter(r => r.path === "/pck").map(r => xmlTag(r.xml!, "ORDERNUM"));
    expect(packaged).toEqual(["5", "6", "7", "8"]);

    const online = (await sale([{ name: "Кава", quantity: 1, unitPrice: 60, amount: 60, legalEntityId: hotel }])).documents[0];
    expect(await doc(online.id)).toMatchObject({ offline: false, local_number: 9, status: "fiscalized" });
  });

  it("refunds a POS sale per seller with ORDERRETNUM and cancels the last check with storno", async () => {
    const { key, documents } = await sale([
      { name: "Лате", quantity: 2, unitPrice: 80, amount: 160, legalEntityId: cafe },
    ]);
    const refund = await refundFiscalSales({ organizationId: org, sourceType: "fb_order", sourceId: key });
    expect(refund.status).toBe("done");
    const refundRow = await doc(refund.documents[0].id);
    expect(refundRow).toMatchObject({ document_type: "refund", status: "fiscalized", original_document_id: documents[0].id });
    expect(xmlTag(refundRow.xml_payload, "DOCSUBTYPE")).toBe("1");
    expect(xmlTag(refundRow.xml_payload, "ORDERRETNUM")).toBe((await doc(documents[0].id)).fiscal_number);
    expect(refundRow.xml_payload).toContain("<AMOUNT>2.000</AMOUNT><PRICE>80.00</PRICE>");
    const again = await refundFiscalSales({ organizationId: org, sourceType: "fb_order", sourceId: key });
    expect(again.documents.map(d => d.id)).toEqual([refundRow.id]);

    const mistake = (await sale([{ name: "Помилкова позиція", quantity: 1, unitPrice: 999, amount: 999, legalEntityId: cafe }])).documents[0];
    const storno = await stornoLastCheck({ organizationId: org, documentId: mistake.id });
    expect(xmlTag(storno.xmlPayload!, "DOCSUBTYPE")).toBe("5");
    expect(xmlTag(storno.xmlPayload!, "ORDERSTORNUM")).toBe((await doc(mistake.id)).fiscal_number);
    await expect(stornoLastCheck({ organizationId: org, documentId: documents[0].id })).rejects.toThrow("останній чек");
  });

  it("closes the shift with a complete Z-report and a close-shift document", async () => {
    const { report } = await xReport(org, hotelRegister);
    expect(report.totals.serviceInput).toBe(500);
    expect(report.totals.serviceOutput).toBe(200);
    const shift = (await pool.query("SELECT id FROM prro_shifts WHERE register_id=$1 AND status='open'", [hotelRegister])).rows[0];
    const result = await closeShift({ organizationId: org, registerId: hotelRegister, shiftId: shift.id, userId: owner });
    const z = await doc(result.zReport.id);
    expect(z).toMatchObject({ document_type: "z_report", status: "fiscalized" });
    expect(z.xml_payload).toContain("<ZREPREALIZ><SUM>4380.00</SUM><ORDERSCNT>4</ORDERSCNT>");
    expect(z.xml_payload).toContain("<SERVICEINPUT>500.00</SERVICEINPUT><SERVICEOUTPUT>200.00</SERVICEOUTPUT>");
    expect(z.xml_payload).toContain("<LETTER>Б</LETTER><PRC>7.00</PRC>");
    expect(xmlTag((await doc(result.closeDocument.id)).xml_payload, "DOCTYPE")).toBe("101");
    expect((await pool.query("SELECT status FROM prro_shifts WHERE id=$1", [shift.id])).rows[0].status).toBe("closed");
    expect(mockFiscalServer.register("4000000001").shiftOpen).toBe(false);

    const cafeShift = (await pool.query("SELECT id FROM prro_shifts WHERE register_id=$1 AND status='open'", [cafeRegister])).rows[0];
    const cafeClose = await closeShift({ organizationId: org, registerId: cafeRegister, shiftId: cafeShift.id });
    const cafeZ = await doc(cafeClose.zReport.id);
    // sale 150 + 160 (999 storned), refund 160
    expect(cafeZ.xml_payload).toContain("<ZREPREALIZ><SUM>310.00</SUM><ORDERSCNT>2</ORDERSCNT>");
    expect(cafeZ.xml_payload).toContain("<ZREPRETURN><SUM>160.00</SUM><ORDERSCNT>1</ORDERSCNT>");
  });

  it("numbers concurrent submissions on one register without gaps or duplicates", async () => {
    await openShift({ organizationId: org, registerId: cafeRegister, signerKeyId: "cafe-kep", userId: owner });
    const drafts = [];
    for (let i = 0; i < 8; i++) {
      const key = randomUUID();
      drafts.push((await orchestrateFiscalization({
        organizationId: org, sourceType: "fb_order", sourceId: key, idempotencyKey: key, paymentChannel: "cash",
        items: [{ name: `Позиція ${i}`, quantity: 1, unitPrice: 10 + i, amount: 10 + i, legalEntityId: cafe }],
      })).documents[0]);
    }
    await Promise.all(drafts.map(d => submitDocument(org, d.id)));
    const numbers = (await pool.query(
      "SELECT local_number FROM fiscal_documents WHERE id = ANY($1) ORDER BY local_number", [drafts.map(d => d.id)],
    )).rows.map(row => row.local_number);
    const start = numbers[0];
    expect(numbers).toEqual(Array.from({ length: 8 }, (_, i) => start + i));
    expect((await register(cafeRegister)).next_local_number).toBe(start + 8);
  });

  it("exposes registers, cash operations and receipts over the API with roles", async () => {
    const waiterToken = signToken({ userId: owner, organizationId: org, propertyId: null, role: "waiter", email: "w@example.test" });
    const denied = await request(app).post("/prro/documents").auth(waiterToken, { type: "bearer" }).send({});
    expect(denied.status).toBe(403);
    const patch = await request(app).patch(`/prro/registers/${cafeRegister}`).auth(token, { type: "bearer" })
      .send({ vatPayer: true, vatNumber: "123456789012" });
    expect(patch.status).toBe(409); // shift open: fiscal settings are frozen
    const cash = await request(app).post(`/prro/registers/${cafeRegister}/cash`).auth(token, { type: "bearer" })
      .send({ kind: "deposit", amount: 100, idempotencyKey: randomUUID() });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const receipt = await request(app).get(`/prro/documents/${cash.body.document.id}/receipt`).auth(token, { type: "bearer" });
    expect(receipt.status).toBe(200);
    expect(receipt.body.receipt).toMatchObject({ registerFiscalNumber: "4000000002", testingNotice: "ТЕСТОВИЙ НЕФІСКАЛЬНИЙ ДОКУМЕНТ" });
    expect(receipt.body.receipt.checkUrl).toContain("https://cabinet.tax.gov.ua/cashregs/check?fn=4000000002");
    const ready = await request(app).get("/prro/readiness").auth(token, { type: "bearer" });
    expect(ready.status).toBe(503);
    expect(ready.body.mode).toBe("mock");
    const xml = decodePrroXml(Buffer.from((await doc(cash.body.document.id)).signed_payload, "base64").subarray(0));
    expect(xml).toContain("<DOCSUBTYPE>2</DOCSUBTYPE>");
  });
});
