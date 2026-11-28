/**
 * Operations on a real PostgreSQL: the tables exist on a fresh database, the
 * housekeeping task created at checkout gets its tenant, and one hotel cannot
 * change or comment on another hotel's tasks, tickets, items or inspections.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import operationsRouter from "../routes/operations.js";
import maintenanceRouter from "../routes/maintenance.js";
import bookingsRouter from "../routes/bookings.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";

const app = express();
app.use(express.json());
app.use("/api/operations", operationsRouter);
app.use("/api/maintenance", maintenanceRouter);
app.use("/api/bookings", bookingsRouter);

const runId = randomUUID().slice(0, 8);
type Tenant = { orgId: number; userId: number; token: string; unitId: number; propertyId: number };
const tenants: Tenant[] = [];

async function makeTenant(tag: string): Promise<Tenant> {
  const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`Ops ${tag} ${runId}`, `ops-${tag}-${runId}`]);
  const orgId = o.rows[0].id;
  const email = `ops-${tag}-${runId}@example.test`;
  const u = await pool.query(`INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, 'Mgr', 'x', 'manager', $2) RETURNING id`, [email, orgId]);
  const p = await pool.query(`INSERT INTO properties (organization_id, name) VALUES ($1, 'Готель') RETURNING id`, [orgId]);
  const un = await pool.query(`INSERT INTO units (property_id, name, category) VALUES ($1, '101', 'std') RETURNING id`, [p.rows[0].id]);
  return {
    orgId, userId: u.rows[0].id, propertyId: p.rows[0].id, unitId: un.rows[0].id,
    token: signToken({ userId: u.rows[0].id, email, role: "manager", organizationId: orgId, propertyId: null }),
  };
}

describe("pilot operations tables and tenant isolation (PostgreSQL)", () => {
  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    tenants.push(await makeTenant("a"), await makeTenant("b"));
  });

  it("dashboard works on a fresh database (tables are created)", async () => {
    const [a] = tenants;
    const res = await request(app).get("/api/operations/dashboard").set("Authorization", `Bearer ${a.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("maintenance");
    expect(res.body).toHaveProperty("lostFound");
  });

  it("checkout creates a cleaning task with the tenant filled in", async () => {
    const [a] = tenants;
    const b = await pool.query(
      `INSERT INTO bookings (unit_id, check_in, check_out, status, total_amount, paid_amount, organization_id)
       VALUES ($1, '2026-11-01', '2026-11-02', 'checked_in', 100, 100, $2) RETURNING id`,
      [a.unitId, a.orgId],
    );
    const res = await request(app).post(`/api/bookings/${b.rows[0].id}/checkout`).set("Authorization", `Bearer ${a.token}`).send({});
    expect(res.status).toBe(200);
    const t = await pool.query(`SELECT organization_id, task_type FROM housekeeping_tasks WHERE unit_id = $1`, [a.unitId]);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].organization_id).toBe(a.orgId);
  });

  it("blocks cross-tenant changes", async () => {
    const [a, b] = tenants;
    const auth = (t: Tenant) => ({ Authorization: `Bearer ${t.token}` });

    const ownTask = await request(app).post("/api/operations/tasks").set(auth(b)).send({ unit_id: b.unitId, title: "Прибрати" });
    expect(ownTask.status).toBe(200);
    expect(ownTask.body.organization_id).toBe(b.orgId);
    const foreignUnit = await request(app).post("/api/operations/tasks").set(auth(a)).send({ unit_id: b.unitId, title: "x" });
    expect(foreignUnit.status).toBe(404);

    expect((await request(app).patch(`/api/operations/tasks/${ownTask.body.id}`).set(auth(a)).send({ status: "completed" })).status).toBe(404);
    expect((await request(app).post(`/api/operations/tasks/${ownTask.body.id}/comment`).set(auth(a)).send({ text: "x" })).status).toBe(404);
    expect((await request(app).patch(`/api/operations/room-board/${b.unitId}/status`).set(auth(a)).send({ status: "dirty" })).status).toBe(404);
    const untouched = await pool.query(`SELECT status FROM housekeeping_tasks WHERE id = $1`, [ownTask.body.id]);
    expect(untouched.rows[0].status).toBe("pending");

    const ticket = await request(app).post("/api/maintenance").set(auth(b)).send({ title: "Кран тече", category: "plumbing" });
    expect(ticket.status).toBe(201);
    const tid = ticket.body.request.id;
    expect((await request(app).post(`/api/maintenance/${tid}/logs`).set(auth(a)).send({ note: "spam" })).status).toBe(404);
    expect((await request(app).post(`/api/operations/maintenance/${tid}/comment`).set(auth(a)).send({ text: "spam" })).status).toBe(404);
    expect((await request(app).patch(`/api/operations/maintenance/${tid}`).set(auth(a)).send({ status: "resolved" })).status).toBe(404);
    const ok = await request(app).post(`/api/operations/maintenance/${tid}/comment`).set(auth(b)).send({ text: "Взяв" });
    expect(ok.status).toBe(200);

    const item = await request(app).post("/api/operations/lost-found").set(auth(b)).send({ description: "Годинник" });
    expect(item.status).toBe(200);
    expect((await request(app).patch(`/api/operations/lost-found/${item.body.id}`).set(auth(a)).send({ status: "claimed" })).status).toBe(404);

    const insp = await request(app).post("/api/operations/inspections").set(auth(b)).send({ unit_id: b.unitId });
    expect(insp.status).toBe(200);
    expect((await request(app).post("/api/operations/inspections").set(auth(a)).send({ unit_id: b.unitId })).status).toBe(404);
    expect((await request(app).patch(`/api/operations/inspections/${insp.body.id}`).set(auth(a)).send({ score: 1 })).status).toBe(404);
  });

  it("rejects callers without an organization instead of using org 1", async () => {
    const token = signToken({ userId: 1, email: "sa@example.test", role: "super_admin", organizationId: null as any, propertyId: null });
    expect((await request(app).get("/api/operations/dashboard").set("Authorization", `Bearer ${token}`)).status).toBe(403);
    expect((await request(app).get("/api/maintenance").set("Authorization", `Bearer ${token}`)).status).toBe(403);
  });
});
