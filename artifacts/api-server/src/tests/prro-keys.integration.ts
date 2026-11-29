import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Private schema per run; see prro-concurrency.integration.ts.
const isolation = vi.hoisted(() => {
  const schema = `prro_keys_${process.pid}_${Math.random().toString(36).slice(2)}`;
  const previousOptions = process.env.PGOPTIONS;
  process.env.PGOPTIONS = `-c search_path=${schema},pg_catalog`;
  process.env.PRRO_MODE = "mock";
  return { schema, previousOptions };
});

import { pool } from "@workspace/db";
import prroRouter from "../routes/prro.js";
import { signToken } from "../lib/auth.js";
import { mockFiscalServer } from "../services/dps-fiscal-server-mock.js";
import { setFiscalTransportForTests } from "../services/prro-engine.js";
import { MOCK_KEY_TYPE } from "../services/prro-signer.js";
import { provisionPaymentFixture } from "./helpers/payment-postgres-fixture.js";

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: "-c search_path=pg_catalog" });
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use((req: any, _res, next) => { req.id = randomUUID(); next(); });
app.use("/prro", prroRouter);

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64");
const cashierCert = b64(readFileSync(new URL("./fixtures/kep-cashier.pem", import.meta.url)));
const sealCert = b64(readFileSync(new URL("./fixtures/kep-seal.pem", import.meta.url)));
const mockKey = b64(JSON.stringify({ type: MOCK_KEY_TYPE, password: "secret-pass" }));

let org: number;
let owner: number;
let tov: number;
let fop: number;
let register: number;
let token: string;
let cashierToken: string;
let manager: number;

const api = (method: "get" | "post" | "patch" | "delete", path: string, auth = token) =>
  request(app)[method](path).set("authorization", `Bearer ${auth}`);
const codes = (items: { code: string; level: string }[]) => Object.fromEntries(items.map(item => [item.code, item.level]));
const upload = (body: Record<string, unknown>) => api("post", "/prro/keys").send({
  legalEntityId: tov, label: "Касир Іваненко", role: "cashier", keyBase64: mockKey, password: "secret-pass",
  certificatesBase64: [cashierCert], keyFileName: "Key-6.dat", ...body,
});

describe("KEP keys in establishment settings and DPS check", () => {
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA "${isolation.schema}"`);
    await provisionPaymentFixture(pool);
    setFiscalTransportForTests(mockFiscalServer);
    org = (await pool.query("INSERT INTO organizations(name,slug) VALUES ('PRRO keys',$1) RETURNING id", [randomUUID()])).rows[0].id;
    owner = (await pool.query(
      `INSERT INTO users(email,name,password_hash,role,organization_id) VALUES ($1,'Власник','x','owner',$2) RETURNING id`,
      [`${randomUUID()}@example.test`, org],
    )).rows[0].id;
    manager = (await pool.query(
      `INSERT INTO users(email,name,password_hash,role,organization_id) VALUES ($1,'Менеджер','x','manager',$2) RETURNING id`,
      [`${randomUUID()}@example.test`, org],
    )).rows[0].id;
    token = signToken({ userId: owner, organizationId: org, propertyId: null, role: "owner", email: "owner@example.test" });
    cashierToken = signToken({ userId: manager, organizationId: org, propertyId: null, role: "manager", email: "m@example.test" });
    [tov, fop] = (await pool.query(
      `INSERT INTO legal_entities(organization_id,name,type,edrpou,address)
       VALUES ($1,'ТОВ Тест Готель','tov','41234567','Київ'),($1,'ФОП Іваненко','fop','3012345678','Київ') RETURNING id`, [org],
    )).rows.map(row => row.id);
    register = (await pool.query(
      `INSERT INTO prro_registers(organization_id,legal_entity_id,name,device_id,fiscal_number,status,testing)
       VALUES ($1,$2,'Рецепція','reception-1','4000000001','registered',true) RETURNING id`, [org, tov],
    )).rows[0].id;
  }, 60_000);

  beforeEach(() => mockFiscalServer.reset());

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

  it("refuses a wrong password and stores nothing", async () => {
    const response = await upload({ password: "wrong" });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain("Невірний пароль");
    expect((await pool.query("SELECT count(*)::int AS n FROM prro_signer_keys")).rows[0].n).toBe(0);
  });

  it("stores the key encrypted, checks it with DPS and fills the local PRRO number", async () => {
    const response = await upload({});
    expect(response.status).toBe(201);
    expect(response.body.result.status).toBe("ok");
    expect(codes(response.body.result.items)).toMatchObject({
      key_opened: "ok", certificate_valid: "ok", cashier_drfo: "ok", dps_key_known: "ok",
      register_local_synced: "ok", register_access: "ok",
    });
    expect(response.body.key).toMatchObject({ drfo: "3012345678", edrpou: "41234567", subjectName: "Іваненко Іван Іванович", status: "ok" });
    const [row] = (await pool.query("SELECT key_container, key_password FROM prro_signer_keys WHERE id=$1", [response.body.key.id])).rows;
    expect(row.key_container.startsWith("enc:")).toBe(true);
    expect(row.key_password.startsWith("enc:")).toBe(true);
    expect((await pool.query("SELECT cash_desk_number FROM prro_registers WHERE id=$1", [register])).rows[0].cash_desk_number).toBe("1");

    const list = await api("get", `/prro/keys?legalEntityId=${tov}`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain("secret-pass");
    expect(JSON.stringify(list.body)).not.toContain("keyContainer");
  });

  it("checks seal ownership against the legal entity", async () => {
    const ok = await upload({ label: "Печатка ТОВ", role: "seal", certificatesBase64: [sealCert] });
    expect(codes(ok.body.result.items)).toMatchObject({ seal_owner_match: "ok" });
    const wrong = await upload({ legalEntityId: fop, label: "Печатка не тієї особи", role: "seal", certificatesBase64: [sealCert] });
    expect(wrong.status).toBe(201);
    expect(wrong.body.result.status).toBe("error");
    expect(codes(wrong.body.result.items)).toMatchObject({ seal_code_missing: "error" });
    await api("delete", `/prro/keys/${wrong.body.key.id}`).expect(200);
    await api("delete", `/prro/keys/${ok.body.key.id}`).expect(200);
  });

  it("shows what DPS says when the PRRO data or cashier registration differ", async () => {
    mockFiscalServer.provision({
      tin: "41234567", name: "ТОВ Тест Готель",
      registers: [
        { fiscalNumber: "4000000001", localNumber: 3, name: "Рецепція", cashiers: ["9999999999"] },
        { fiscalNumber: "4000000009", localNumber: 1, name: "Бар", cashiers: ["3012345678"] },
      ],
    });
    const [key] = (await api("get", `/prro/keys?legalEntityId=${tov}`)).body.keys;
    const checked = await api("post", `/prro/keys/${key.id}/check`).send({});
    expect(checked.status).toBe(200);
    expect(checked.body.result.status).toBe("error");
    const items = codes(checked.body.result.items);
    expect(items).toMatchObject({ dps_register_missing: "info", register_not_in_dps: "error" });
    expect(checked.body.result.dps.registrars.map((item: any) => item.fiscalNumber)).toEqual(["4000000009"]);

    const entity = await api("post", `/prro/legal-entities/${tov}/dps-check`).send({});
    expect(entity.status).toBe(200);
    expect(codes(entity.body.items)).toMatchObject({ register_without_key: "error" });
  });

  it("corrects the local number from DPS and then opens a shift with the stored key", async () => {
    mockFiscalServer.provision({
      tin: "41234567", name: "ТОВ Тест Готель",
      registers: [{ fiscalNumber: "4000000001", localNumber: 3, name: "Рецепція", cashiers: ["3012345678"] }],
    });
    const [key] = (await api("get", `/prro/keys?legalEntityId=${tov}`)).body.keys;
    const checked = await api("post", `/prro/keys/${key.id}/check`).send({});
    expect(codes(checked.body.result.items)).toMatchObject({ register_local_synced: "warning", register_access: "ok" });
    expect((await pool.query("SELECT cash_desk_number FROM prro_registers WHERE id=$1", [register])).rows[0].cash_desk_number).toBe("3");

    const entity = await api("post", `/prro/legal-entities/${tov}/dps-check`).send({});
    expect(codes(entity.body.items)).toMatchObject({ register_ready: "ok" });

    const opened = await api("post", `/prro/registers/${register}/shifts/open`).send({ keyId: key.id });
    expect(opened.status).toBe(201);
    expect(opened.body.shift.signerKeyId).toBe(`db:${key.id}`);
    expect(opened.body.document.status).toBe("fiscalized");

    const busy = await api("delete", `/prro/keys/${key.id}`);
    expect(busy.status).toBe(409);
    const mismatch = await api("post", `/prro/keys/${key.id}/check`).send({});
    expect(codes(mismatch.body.result.items)).toMatchObject({ register_access: "ok" });
  });

  it("keeps a cashier's key for that cashier and reports an unreachable DPS as a warning", async () => {
    const assigned = await upload({ label: "Ключ менеджера", cashierUserId: owner });
    expect(assigned.status).toBe(201);
    const refused = await api("post", `/prro/registers/${register}/shifts/open`, cashierToken).send({ keyId: assigned.body.key.id });
    expect(refused.status).toBe(403);

    mockFiscalServer.failNext("not_sent");
    const offline = await api("post", `/prro/keys/${assigned.body.key.id}/check`).send({});
    expect(offline.body.result.status).toBe("warning");
    expect(codes(offline.body.result.items)).toMatchObject({ dps_unreachable: "warning" });

    const foreign = await api("patch", `/prro/keys/${assigned.body.key.id}`).send({ cashierUserId: 999999 });
    expect(foreign.status).toBe(400);
    const wrongPassword = await api("patch", `/prro/keys/${assigned.body.key.id}`).send({ password: "nope" });
    expect(wrongPassword.status).toBe(400);
  });
});
