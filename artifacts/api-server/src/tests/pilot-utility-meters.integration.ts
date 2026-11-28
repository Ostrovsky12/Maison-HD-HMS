/**
 * Utility meters on a real PostgreSQL: a main water meter with SPA / hotel /
 * restaurant sub-meters, monthly consumption per point, the imbalance between
 * the main meter and the sum of points, reading validation and roles.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import metersRouter from "../routes/meters.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";

const app = express();
app.use(express.json());
app.use("/api/meters", metersRouter);

const runId = randomUUID().slice(0, 8);
let orgId: number;
let otherOrgToken: string;
const staff: Record<string, { id: number; token: string }> = {};
const auth = (role: string) => ({ Authorization: `Bearer ${staff[role].token}` });

async function reading(meterId: number, readingDate: string, value: number, role = "technician", extra: any = {}) {
  return request(app).post(`/api/meters/${meterId}/readings`).set(auth(role)).send({ readingDate, value, ...extra });
}

describe("utility meters (PostgreSQL)", () => {
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`Met ${runId}`, `met-${runId}`]);
    orgId = o.rows[0].id;
    for (const role of ["technician", "manager", "housekeeping"]) {
      const email = `met-${role}-${runId}@example.test`;
      const u = await pool.query(`INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [email, role, role, orgId]);
      staff[role] = { id: u.rows[0].id, token: signToken({ userId: u.rows[0].id, email, role, organizationId: orgId, propertyId: null }) };
    }
    const o2 = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`Met2 ${runId}`, `met2-${runId}`]);
    const u2 = await pool.query(`INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, 'x', 'x', 'manager', $2) RETURNING id`, [`met2-${runId}@example.test`, o2.rows[0].id]);
    otherOrgToken = signToken({ userId: u2.rows[0].id, email: "x", role: "manager", organizationId: o2.rows[0].id, propertyId: null });
  });

  it("sets up a total meter with points; housekeeper cannot add meters", async () => {
    const denied = await request(app).post("/api/meters").set(auth("housekeeping")).send({ name: "X", resource: "water" });
    expect(denied.status).toBe(403);
    const total = await request(app).post("/api/meters").set(auth("technician"))
      .send({ name: "Вода — ввід", resource: "water", point: "total", tariff: 40 });
    expect(total.status).toBe(201);
    expect(total.body.meter.unit).toBe("м³");
    ids.total = total.body.meter.id;
    for (const [key, point] of [["spa", "spa"], ["hotel", "hotel"], ["rest", "restaurant"]]) {
      const r = await request(app).post("/api/meters").set(auth("manager"))
        .send({ name: `Вода — ${point}`, resource: "water", point, parentMeterId: ids.total, tariff: 40 });
      expect(r.status).toBe(201);
      ids[key] = r.body.meter.id;
    }
    const wrong = await request(app).post("/api/meters").set(auth("manager"))
      .send({ name: "Світло SPA", resource: "electricity", point: "spa", parentMeterId: ids.total });
    expect(wrong.status).toBe(400);
    const foreign = await request(app).post(`/api/meters/${ids.total}/readings`).set({ Authorization: `Bearer ${otherOrgToken}` }).send({ value: 1 });
    expect(foreign.status).toBe(404);
  });

  it("computes monthly consumption per point and the imbalance", async () => {
    const start = { total: 1000, spa: 100, hotel: 500, rest: 200 };
    const end = { total: 1300, spa: 180, hotel: 600, rest: 290 }; // 300 vs 80+100+90 = 270
    for (const [k, v] of Object.entries(start)) expect((await reading(ids[k], "2026-08-31", v)).status).toBe(201);
    for (const [k, v] of Object.entries(end)) {
      const r = await reading(ids[k], "2026-09-30", v, "housekeeping");
      expect(r.status).toBe(201);
      expect(r.body.reading.consumption).toBe(v - (start as any)[k]);
    }
    const s = await request(app).get("/api/meters/summary?month=2026-09").set(auth("manager"));
    expect(s.status).toBe(200);
    const bal = s.body.balances.find((b: any) => b.meterId === ids.total);
    expect(bal).toMatchObject({ total: 300, sumOfPoints: 270, imbalance: 30, imbalancePct: 10 });
    expect(bal.points.find((p: any) => p.point === "spa").consumption).toBe(80);
    // Sub-meters are not double counted in the resource total.
    expect(s.body.byResource.water).toMatchObject({ consumption: 300, cost: 12000 });

    const csv = await request(app).get("/api/meters/export.csv?month=2026-09").set(auth("manager"));
    expect(csv.text).toContain("Небаланс: Вода — ввід");
  });

  it("validates readings: lower than previous, duplicate date, reset, correction", async () => {
    const low = await reading(ids.spa, "2026-10-05", 150);
    expect(low.status).toBe(400);
    expect(low.body.code).toBe("LOWER_THAN_PREVIOUS");
    const between = await reading(ids.spa, "2026-09-15", 190);
    expect(between.body.code).toBe("HIGHER_THAN_NEXT");
    const dup = await reading(ids.spa, "2026-09-30", 185);
    expect(dup.status).toBe(409);
    const reset = await reading(ids.spa, "2026-10-05", 3, "technician", { isReset: true, note: "Новий лічильник" });
    expect(reset.status).toBe(201);
    expect(reset.body.reading.consumption).toBeNull();

    const list = await request(app).get(`/api/meters/readings?month=2026-09&meterId=${ids.spa}`).set(auth("manager"));
    const last = list.body.readings.find((r: any) => r.reading_date === "2026-09-30");
    expect(last.consumption).toBe(80);
    expect((await request(app).patch(`/api/meters/readings/${last.id}`).set(auth("technician")).send({ value: 170 })).status).toBe(403);
    const fix = await request(app).patch(`/api/meters/readings/${last.id}`).set(auth("manager")).send({ value: 170 });
    expect(fix.status).toBe(200);
    expect(fix.body.reading).toMatchObject({ value: 170, previous_value: 180 });
    const s = await request(app).get("/api/meters/summary?month=2026-09").set(auth("manager"));
    expect(s.body.balances[0].points.find((p: any) => p.point === "spa").consumption).toBe(70);
  });

  it("lists meters that need a reading", async () => {
    const fresh = await request(app).post("/api/meters").set(auth("manager"))
      .send({ name: "Світло — будинки", resource: "electricity", point: "houses" });
    const due = await request(app).get("/api/meters/due").set(auth("technician"));
    expect(due.body.meters.map((m: any) => m.id)).toContain(fresh.body.meter.id);
    expect((await request(app).delete(`/api/meters/${fresh.body.meter.id}`).set(auth("technician"))).status).toBe(403);
    expect((await request(app).delete(`/api/meters/${fresh.body.meter.id}`).set(auth("manager"))).status).toBe(200);
    const list = await request(app).get("/api/meters").set(auth("manager"));
    expect(list.body.meters.some((m: any) => m.id === fresh.body.meter.id)).toBe(false);
  });
});
