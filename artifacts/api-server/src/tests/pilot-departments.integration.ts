/**
 * Department notifications and field-staff cabinets on a real PostgreSQL:
 * checkout → housekeeping, cleaned → reception (room becomes clean),
 * repair done → author, out-of-order room → reception and back in service.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import bookingsRouter from "../routes/bookings.js";
import housekeepingRouter from "../routes/housekeeping.js";
import maintenanceRouter from "../routes/maintenance.js";
import { signToken } from "../lib/auth.js";
import { ensurePilotSchema } from "../lib/pilot-schema.js";

const app = express();
app.use(express.json());
app.use("/api/bookings", bookingsRouter);
app.use("/api/housekeeping", housekeepingRouter);
app.use("/api/maintenance", maintenanceRouter);

const runId = randomUUID().slice(0, 8);
let orgId: number;
let unitId: number;
const staff: Record<string, { id: number; token: string }> = {};

async function notes(userId: number) {
  const { rows } = await pool.query(`SELECT type::text AS type, title, message FROM notifications WHERE user_id = $1 ORDER BY id`, [userId]);
  return rows;
}

describe("department notifications (PostgreSQL)", () => {
  beforeAll(async () => {
    await ensurePilotSchema({ warn: (o, m) => console.warn(m, o) });
    const o = await pool.query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [`Dept ${runId}`, `dept-${runId}`]);
    orgId = o.rows[0].id;
    for (const role of ["reception", "housekeeping", "technician", "manager"]) {
      const email = `dept-${role}-${runId}@example.test`;
      const u = await pool.query(`INSERT INTO users (email, name, password_hash, role, organization_id) VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [email, role, role, orgId]);
      staff[role] = { id: u.rows[0].id, token: signToken({ userId: u.rows[0].id, email, role, organizationId: orgId, propertyId: null }) };
    }
    const p = await pool.query(`INSERT INTO properties (organization_id, name) VALUES ($1, 'Готель') RETURNING id`, [orgId]);
    const un = await pool.query(`INSERT INTO units (property_id, name, category) VALUES ($1, 'Номер 7', 'std') RETURNING id`, [p.rows[0].id]);
    unitId = un.rows[0].id;
  });

  it("checkout → housekeeping; cleaned → reception, room clean", async () => {
    const b = await pool.query(
      `INSERT INTO bookings (unit_id, check_in, check_out, status, total_amount, paid_amount, organization_id)
       VALUES ($1, '2026-11-01', '2026-11-02', 'checked_in', 100, 100, $2) RETURNING id`,
      [unitId, orgId],
    );
    const out = await request(app).post(`/api/bookings/${b.rows[0].id}/checkout`).set("Authorization", `Bearer ${staff.reception.token}`).send({});
    expect(out.status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));
    expect((await notes(staff.housekeeping.id)).map((n) => n.type)).toContain("checkout");
    expect(await notes(staff.reception.id)).toHaveLength(0);
    const unit = await pool.query(`SELECT housekeeping_status::text AS hs FROM units WHERE id = $1`, [unitId]);
    expect(unit.rows[0].hs).toBe("dirty");

    const hk = { Authorization: `Bearer ${staff.housekeeping.token}` };
    const list = await request(app).get("/api/housekeeping/my-tasks").set(hk);
    expect(list.status).toBe(200);
    const task = list.body.find((t: any) => t.unitId === unitId);
    expect(task).toMatchObject({ mine: null, status: "pending" });
    expect((await request(app).post(`/api/housekeeping/tasks/${task.id}/claim`).set(hk)).status).toBe(200);
    const tick = await request(app).patch(`/api/housekeeping/tasks/${task.id}/checklist`).set(hk).send({ itemId: "1", checked: true });
    expect(tick.body.checklist[0].checked).toBe(true);
    expect((await request(app).post(`/api/housekeeping/tasks/${task.id}/complete`).set(hk).send({})).status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));
    const after = await pool.query(`SELECT housekeeping_status::text AS hs FROM units WHERE id = $1`, [unitId]);
    expect(after.rows[0].hs).toBe("clean");
    expect((await notes(staff.reception.id)).map((n) => n.title)).toContain("Номер готовий");

    // Somebody else cannot claim a taken task.
    const again = await request(app).post(`/api/housekeeping/tasks/${task.id}/claim`).set("Authorization", `Bearer ${staff.manager.token}`);
    expect(again.status).toBe(409);
  });

  it("repair request: technicians notified, room out of order, author told when done", async () => {
    const rec = { Authorization: `Bearer ${staff.reception.token}` };
    const created = await request(app).post("/api/maintenance").set(rec).send({ title: "Не працює кондиціонер", category: "hvac", unitId, blocksRoom: true });
    expect(created.status).toBe(201);
    await new Promise((r) => setTimeout(r, 150));
    expect((await notes(staff.technician.id)).map((n) => n.type)).toContain("maintenance");
    let unit = await pool.query(`SELECT status::text AS s FROM units WHERE id = $1`, [unitId]);
    expect(unit.rows[0].s).toBe("maintenance");
    expect((await notes(staff.reception.id)).length).toBeGreaterThanOrEqual(1);

    const before = (await notes(staff.reception.id)).length;
    const done = await request(app).patch(`/api/maintenance/${created.body.request.id}`)
      .set("Authorization", `Bearer ${staff.technician.token}`).send({ status: "resolved", resolutionNotes: "Замінено конденсатор" });
    expect(done.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const recNotes = await notes(staff.reception.id);
    expect(recNotes.length).toBeGreaterThan(before);
    expect(recNotes.map((n) => n.title)).toEqual(expect.arrayContaining(["Заявку виконано", "Номер знову в продажу"]));
    unit = await pool.query(`SELECT status::text AS s FROM units WHERE id = $1`, [unitId]);
    expect(unit.rows[0].s).toBe("active");
  });
});
