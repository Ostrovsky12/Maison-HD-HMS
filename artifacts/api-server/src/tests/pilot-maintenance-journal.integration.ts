/**
 * Technical journal and planned maintenance on a real PostgreSQL:
 * a "every 45 days" schedule opens one request when its notice window starts,
 * resolving it moves the next date ~45 days ahead, journal rows are
 * append-only, and deleting a request archives it instead.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import maintenanceRouter from "../routes/maintenance.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";
import { generateDueMaintenance } from "../lib/maintenance-schedule.js";

const app = express();
app.use(express.json());
app.use("/api/maintenance", maintenanceRouter);

const runId = randomUUID().slice(0, 8);
let orgId: number;
const staff: Record<string, { id: number; token: string }> = {};
const auth = (role: string) => ({ Authorization: `Bearer ${staff[role].token}` });

describe("technical journal and planned maintenance (PostgreSQL)", () => {
  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`TO ${runId}`, `to-${runId}`]);
    orgId = o.rows[0].id;
    for (const role of ["technician", "manager", "reception"]) {
      const email = `to-${role}-${runId}@example.test`;
      const u = await pool.query(`INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [email, role, role, orgId]);
      staff[role] = { id: u.rows[0].id, token: signToken({ userId: u.rows[0].id, email, role, organizationId: orgId, propertyId: null }) };
    }
  });

  it("validates the custom interval", async () => {
    const bad = await request(app).post("/api/maintenance/schedules").set(auth("manager"))
      .send({ title: "Фільтри", frequency: "custom" });
    expect(bad.status).toBe(400);
    const bad2 = await request(app).post("/api/maintenance/schedules").set(auth("manager"))
      .send({ title: "Фільтри", intervalDays: 0 });
    expect(bad2.status).toBe(400);
  });

  it("every 45 days: one request per cycle, next date moves after resolve", async () => {
    const due = new Date(Date.now() + 2 * 86400_000);
    const created = await request(app).post("/api/maintenance/schedules").set(auth("manager")).send({
      title: "Заміна фільтрів SPA", category: "pool", intervalDays: 45, nextDueAt: due.toISOString(),
      advanceNoticeDays: 3, assignedToUserId: staff.technician.id,
    });
    expect(created.status).toBe(201);
    expect(created.body.schedule).toMatchObject({ frequency: "custom", interval_days: 45 });
    const scheduleId = created.body.schedule.id;

    // Before the notice window nothing happens.
    const early = await generateDueMaintenance(pool as any, { orgId, now: new Date(Date.now() - 5 * 86400_000), notify: false });
    expect(early).toHaveLength(0);

    const first = await generateDueMaintenance(pool as any, { orgId });
    expect(first).toHaveLength(1);
    const again = await generateDueMaintenance(pool as any, { orgId });
    expect(again).toHaveLength(0);

    // The technician sees it among their requests.
    const mine = await request(app).get("/api/maintenance?assignedToMe=true").set(auth("technician"));
    const req1 = mine.body.requests.find((r: any) => r.id === first[0]);
    expect(req1).toMatchObject({ title: "[ТО] Заміна фільтрів SPA", recurring_schedule_id: scheduleId, status: "open" });
    await new Promise((r) => setTimeout(r, 150));
    const n = await pool.query(`SELECT title FROM notifications WHERE user_id = $1`, [staff.technician.id]);
    expect(n.rows.map((x) => x.title)).toContain("🗓 Планове ТО");

    const done = await request(app).patch(`/api/maintenance/${first[0]}`).set(auth("technician")).send({ status: "resolved" });
    expect(done.status).toBe(200);
    const s = await pool.query(`SELECT next_due_at, open_request_id, last_performed_at FROM maintenance_schedules WHERE id = $1`, [scheduleId]);
    expect(s.rows[0].open_request_id).toBeNull();
    expect(s.rows[0].last_performed_at).not.toBeNull();
    const days = (new Date(s.rows[0].next_due_at).getTime() - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(44.9);
    expect(days).toBeLessThan(45.1);
    expect(await generateDueMaintenance(pool as any, { orgId })).toHaveLength(0);
  });

  it("perform closes the open request instead of duplicating it", async () => {
    const created = await request(app).post("/api/maintenance/schedules").set(auth("manager")).send({
      title: "Котельня", intervalDays: 30, nextDueAt: new Date().toISOString(),
    });
    const scheduleId = created.body.schedule.id;
    const [openId] = await generateDueMaintenance(pool as any, { orgId, notify: false });
    expect(openId).toBeDefined();
    const perf = await request(app).post(`/api/maintenance/schedules/${scheduleId}/perform`).set(auth("technician")).send({ notes: "ок" });
    expect(perf.status).toBe(200);
    expect(perf.body.requestId).toBe(openId);
    const count = await pool.query(`SELECT COUNT(*)::int AS c FROM maintenance_requests WHERE recurring_schedule_id = $1`, [scheduleId]);
    expect(count.rows[0].c).toBe(1);
    const st = await pool.query(`SELECT status::text AS s FROM maintenance_requests WHERE id = $1`, [openId]);
    expect(st.rows[0].s).toBe("resolved");
  });

  it("journal is append-only; delete archives; CSV export", async () => {
    const r = await request(app).post("/api/maintenance").set(auth("reception")).send({ title: "Тече кран", category: "plumbing" });
    expect(r.status).toBe(201);
    const id = r.body.request.id;
    await request(app).post(`/api/maintenance/${id}/logs`).set(auth("technician")).send({ note: "Замінив прокладку" });

    await expect(pool.query(`UPDATE maintenance_logs SET note = 'x' WHERE request_id = $1`, [id])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM maintenance_logs WHERE request_id = $1`, [id])).rejects.toThrow(/append-only/);

    expect((await request(app).delete(`/api/maintenance/${id}`).set(auth("technician"))).status).toBe(403);
    expect((await request(app).delete(`/api/maintenance/${id}`).set(auth("manager"))).status).toBe(200);
    const still = await pool.query(`SELECT archived_at FROM maintenance_requests WHERE id = $1`, [id]);
    expect(still.rows[0].archived_at).not.toBeNull();
    const list = await request(app).get("/api/maintenance").set(auth("manager"));
    expect(list.body.requests.some((x: any) => x.id === id)).toBe(false);
    const arch = await request(app).get("/api/maintenance?archived=true").set(auth("manager"));
    expect(arch.body.requests.some((x: any) => x.id === id)).toBe(true);

    const csv = await request(app).get("/api/maintenance/journal.csv").set(auth("manager"));
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.text).toContain("Тече кран");
    expect(csv.text).toContain("Замінив прокладку");
  });
});
