import { Router } from "express";
import { pool } from "@workspace/db";
import { requireAuth } from "../lib/auth.js";
import {
  METER_POINTS, METER_RESOURCES, DEFAULT_UNIT, READINGS_WITH_CONSUMPTION_SQL,
  checkReadingOrder, meterSummary, metersDue, monthRange,
} from "../lib/utility-meters.js";

/**
 * /api/meters — utility meter readings. Every staff member of the hotel can
 * enter a reading (technician, housekeeper, reception); setting up meters is
 * for managers and technicians; correcting a saved reading is for managers
 * and keeps the previous value.
 */
const router = Router();
const SETUP_ROLES = new Set(["super_admin", "owner", "manager", "technician"]);
const MANAGER_ROLES = new Set(["super_admin", "owner", "manager"]);

function orgOf(req: any): number {
  return Number(req.user?.organizationId ?? req.user?.organization_id);
}
function userOf(req: any): number | null {
  return req.user?.userId ?? req.user?.id ?? null;
}
const role = (req: any) => String(req.user?.role ?? "");

router.use(requireAuth, (req: any, res, next) => {
  const orgId = orgOf(req);
  if (!Number.isInteger(orgId) || orgId <= 0) {
    res.status(403).json({ error: "Виберіть готель (організацію)" });
    return;
  }
  next();
});

function isDate(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s).getTime());
}

type MeterBody = Record<string, any>;
async function validateMeter(orgId: number, b: MeterBody, selfId?: number): Promise<string | null> {
  if (b.name !== undefined && !String(b.name).trim()) return "Вкажіть назву лічильника";
  if (b.resource !== undefined && !(METER_RESOURCES as readonly string[]).includes(b.resource)) return "Невідомий ресурс";
  if (b.point !== undefined && !(METER_POINTS as readonly string[]).includes(b.point)) return "Невідома точка обліку";
  if (b.multiplier !== undefined && !(Number(b.multiplier) > 0)) return "Коефіцієнт має бути більшим за 0";
  if (b.tariff !== undefined && b.tariff !== null && b.tariff !== "" && !(Number(b.tariff) >= 0)) return "Невірний тариф";
  if (b.readingIntervalDays !== undefined && !(Number.isInteger(Number(b.readingIntervalDays)) && Number(b.readingIntervalDays) >= 1 && Number(b.readingIntervalDays) <= 366)) {
    return "Періодичність: від 1 до 366 днів";
  }
  if (b.parentMeterId) {
    const pid = Number(b.parentMeterId);
    if (selfId && pid === selfId) return "Лічильник не може бути сам собі загальним";
    const p = await pool.query(`SELECT id, resource, parent_meter_id FROM utility_meters WHERE id = $1 AND organization_id = $2`, [pid, orgId]);
    if (!p.rows[0]) return "Загальний лічильник не знайдено";
    if (b.resource && p.rows[0].resource !== b.resource) return "Загальний лічильник має бути того ж ресурсу";
    if (selfId && p.rows[0].parent_meter_id === selfId) return "Циклічна підпорядкованість лічильників";
  }
  if (b.propertyId) {
    const p = await pool.query(`SELECT 1 FROM properties WHERE id = $1 AND organization_id = $2`, [Number(b.propertyId), orgId]);
    if (!p.rows.length) return "Обʼєкт не знайдено";
  }
  return null;
}

// ─── Meters ──────────────────────────────────────────────────────────────────
router.get("/", async (req: any, res) => {
  try {
    const orgId = orgOf(req);
    const { rows } = await pool.query(
      `SELECT m.*, m.multiplier::float8 AS multiplier, m.tariff::float8 AS tariff,
          p.name AS property_name, pm.name AS parent_name,
          last.reading_date::text AS last_reading_date, last.value::float8 AS last_value,
          (last.reading_date IS NULL OR last.reading_date <= CURRENT_DATE - make_interval(days => m.reading_interval_days)) AS is_due
         FROM utility_meters m
         LEFT JOIN properties p ON p.id = m.property_id
         LEFT JOIN utility_meters pm ON pm.id = m.parent_meter_id
         LEFT JOIN LATERAL (
           SELECT reading_date, value FROM meter_readings r WHERE r.meter_id = m.id ORDER BY reading_date DESC LIMIT 1
         ) last ON TRUE
        WHERE m.organization_id = $1 AND ($2::boolean OR m.is_active = TRUE)
        ORDER BY m.resource, m.parent_meter_id NULLS FIRST, m.sort_order, m.name`,
      [orgId, req.query.all === "true"],
    );
    res.json({ meters: rows, resources: METER_RESOURCES, points: METER_POINTS, units: DEFAULT_UNIT });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/", async (req: any, res) => {
  try {
    if (!SETUP_ROLES.has(role(req))) return res.status(403).json({ error: "Додавати лічильники може керівник або технік" });
    const orgId = orgOf(req);
    const b = req.body ?? {};
    if (!b.name || !b.resource) return res.status(400).json({ error: "Вкажіть назву і ресурс" });
    const err = await validateMeter(orgId, b);
    if (err) return res.status(400).json({ error: err });
    const { rows } = await pool.query(
      `INSERT INTO utility_meters (organization_id, property_id, parent_meter_id, name, resource, point, unit,
          serial_number, multiplier, tariff, reading_interval_days, sort_order, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [orgId, b.propertyId || null, b.parentMeterId || null, String(b.name).trim(), b.resource, b.point || "other",
        b.unit || DEFAULT_UNIT[b.resource], b.serialNumber || null, b.multiplier ?? 1,
        b.tariff === "" || b.tariff == null ? null : b.tariff, b.readingIntervalDays ?? 30, b.sortOrder ?? 0, b.notes || null],
    );
    res.status(201).json({ meter: rows[0] });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.patch("/:id", async (req: any, res) => {
  try {
    if (!SETUP_ROLES.has(role(req))) return res.status(403).json({ error: "Змінювати лічильники може керівник або технік" });
    const orgId = orgOf(req);
    const id = Number(req.params.id);
    const cur = await pool.query(`SELECT * FROM utility_meters WHERE id = $1 AND organization_id = $2`, [id, orgId]);
    if (!cur.rows[0]) return res.status(404).json({ error: "Лічильник не знайдено" });
    const b = req.body ?? {};
    const err = await validateMeter(orgId, { ...b, resource: b.resource ?? cur.rows[0].resource }, id);
    if (err) return res.status(400).json({ error: err });
    const map: Record<string, string> = {
      name: "name", resource: "resource", point: "point", unit: "unit", serialNumber: "serial_number",
      multiplier: "multiplier", tariff: "tariff", readingIntervalDays: "reading_interval_days",
      isActive: "is_active", sortOrder: "sort_order", notes: "notes", parentMeterId: "parent_meter_id", propertyId: "property_id",
    };
    const sets: string[] = [];
    const params: any[] = [];
    for (const [k, col] of Object.entries(map)) {
      if (b[k] === undefined) continue;
      params.push(b[k] === "" ? null : b[k]);
      sets.push(`${col} = $${params.length}`);
    }
    if (!sets.length) return res.json({ meter: cur.rows[0] });
    params.push(id, orgId);
    const { rows } = await pool.query(
      `UPDATE utility_meters SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${params.length - 1} AND organization_id = $${params.length} RETURNING *`,
      params,
    );
    res.json({ meter: rows[0] });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Meters are deactivated, never deleted: readings stay for reports.
router.delete("/:id", async (req: any, res) => {
  try {
    if (!MANAGER_ROLES.has(role(req))) return res.status(403).json({ error: "Лише керівник" });
    const { rowCount } = await pool.query(
      `UPDATE utility_meters SET is_active = FALSE, updated_at = NOW() WHERE id = $1 AND organization_id = $2`,
      [Number(req.params.id), orgOf(req)],
    );
    if (!rowCount) return res.status(404).json({ error: "Лічильник не знайдено" });
    res.json({ success: true, deactivated: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Readings ────────────────────────────────────────────────────────────────
router.get("/due", async (req: any, res) => {
  try {
    res.json({ meters: await metersDue(pool, orgOf(req)) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/summary", async (req: any, res) => {
  try {
    const range = req.query.from && req.query.to
      ? (isDate(req.query.from) && isDate(req.query.to) ? { from: req.query.from, to: req.query.to } : null)
      : monthRange(req.query.month as string | undefined);
    if (!range) return res.status(400).json({ error: "Невірний період" });
    res.json(await meterSummary(pool, orgOf(req), range.from, range.to));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/readings", async (req: any, res) => {
  try {
    const orgId = orgOf(req);
    const range = monthRange(req.query.month as string | undefined);
    if (!range) return res.status(400).json({ error: "Невірний місяць" });
    const meterId = req.query.meterId ? Number(req.query.meterId) : null;
    const plain = await pool.query(
      `WITH c AS (${READINGS_WITH_CONSUMPTION_SQL})
       SELECT c.id, c.meter_id, c.reading_date::text AS reading_date, c.value::float8 AS value, c.consumption::float8 AS consumption,
          c.prev_date::text AS prev_date, c.is_reset, c.photo_url, c.note, c.user_id, c.created_at, c.corrected_at,
          c.previous_value::float8 AS previous_value, u.name AS user_name,
          m.name AS meter_name, m.unit, m.resource, m.point
         FROM c JOIN utility_meters m ON m.id = c.meter_id
         LEFT JOIN users u ON u.id = c.user_id
        WHERE c.reading_date >= $2::date AND c.reading_date < $3::date
          AND ($4::int IS NULL OR c.meter_id = $4)
        ORDER BY c.reading_date DESC, m.sort_order, m.name`,
      [orgId, range.from, range.to, meterId],
    );
    res.json({ readings: plain.rows });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

async function neighbours(meterId: number, date: string, excludeId?: number) {
  const prev = await pool.query(
    `SELECT value::float8 AS value, reading_date::text AS reading_date FROM meter_readings
      WHERE meter_id = $1 AND reading_date < $2::date AND ($3::int IS NULL OR id <> $3)
      ORDER BY reading_date DESC LIMIT 1`,
    [meterId, date, excludeId ?? null],
  );
  const next = await pool.query(
    `SELECT value::float8 AS value, reading_date::text AS reading_date, is_reset FROM meter_readings
      WHERE meter_id = $1 AND reading_date > $2::date AND ($3::int IS NULL OR id <> $3)
      ORDER BY reading_date ASC LIMIT 1`,
    [meterId, date, excludeId ?? null],
  );
  return { prev: prev.rows[0] ?? null, next: next.rows[0] ?? null };
}

router.post("/:id/readings", async (req: any, res) => {
  try {
    const orgId = orgOf(req);
    const meterId = Number(req.params.id);
    const m = await pool.query(`SELECT id, is_active FROM utility_meters WHERE id = $1 AND organization_id = $2`, [meterId, orgId]);
    if (!m.rows[0]) return res.status(404).json({ error: "Лічильник не знайдено" });
    if (!m.rows[0].is_active) return res.status(400).json({ error: "Лічильник вимкнено" });
    const b = req.body ?? {};
    const date = b.readingDate ?? new Date().toISOString().slice(0, 10);
    if (!isDate(date)) return res.status(400).json({ error: "Невірна дата" });
    if (date > new Date(Date.now() + 86400_000).toISOString().slice(0, 10)) return res.status(400).json({ error: "Дата в майбутньому" });
    const value = Number(b.value);
    const { prev, next } = await neighbours(meterId, date);
    const check = checkReadingOrder(value, prev, next, !!b.isReset);
    if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
    const ins = await pool.query(
      `INSERT INTO meter_readings (organization_id, meter_id, reading_date, value, is_reset, photo_url, note, user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (meter_id, reading_date) DO NOTHING
       RETURNING id, reading_date::text AS reading_date, value::float8 AS value`,
      [orgId, meterId, date, value, !!b.isReset, b.photoUrl || null, b.note || null, userOf(req)],
    );
    if (!ins.rows[0]) {
      return res.status(409).json({ error: "На цю дату показник уже внесено. Виправити може керівник.", code: "DUPLICATE_DATE" });
    }
    const consumption = !b.isReset && prev ? Math.round((value - Number(prev.value)) * 1000) / 1000 : null;
    res.status(201).json({ reading: { ...ins.rows[0], consumption, prevValue: prev?.value ?? null } });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Correction keeps the previous value and who changed it.
router.patch("/readings/:readingId", async (req: any, res) => {
  try {
    if (!MANAGER_ROLES.has(role(req))) return res.status(403).json({ error: "Виправляти показники може лише керівник" });
    const orgId = orgOf(req);
    const id = Number(req.params.readingId);
    const cur = await pool.query(`SELECT *, reading_date::text AS reading_day FROM meter_readings WHERE id = $1 AND organization_id = $2`, [id, orgId]);
    const r = cur.rows[0];
    if (!r) return res.status(404).json({ error: "Показник не знайдено" });
    const b = req.body ?? {};
    const value = b.value !== undefined ? Number(b.value) : Number(r.value);
    const isReset = b.isReset !== undefined ? !!b.isReset : r.is_reset;
    const { prev, next } = await neighbours(r.meter_id, r.reading_day, id);
    const check = checkReadingOrder(value, prev, next, isReset);
    if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
    const { rows } = await pool.query(
      `UPDATE meter_readings SET value = $3, is_reset = $4, note = COALESCE($5, note), photo_url = COALESCE($6, photo_url),
          previous_value = CASE WHEN value <> $3 THEN value ELSE previous_value END,
          corrected_by_user_id = $7, corrected_at = NOW()
        WHERE id = $1 AND organization_id = $2 RETURNING id, value::float8 AS value, previous_value::float8 AS previous_value`,
      [id, orgId, value, isReset, b.note ?? null, b.photoUrl ?? null, userOf(req)],
    );
    res.json({ reading: rows[0] });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let t = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[";\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

router.get("/export.csv", async (req: any, res) => {
  try {
    const range = monthRange(req.query.month as string | undefined);
    if (!range) return res.status(400).json({ error: "Невірний місяць" });
    const s = await meterSummary(pool, orgOf(req), range.from, range.to);
    const lines = [["Ресурс", "Лічильник", "Точка", "Загальний", "Споживання", "Од.", "Тариф", "Вартість, грн"].join(";")];
    for (const m of s.meters) {
      const parent = s.meters.find((p) => p.id === m.parent_meter_id);
      lines.push([m.resource, m.name, m.point, parent?.name ?? "", String(m.consumption).replace(".", ","), m.unit,
        m.tariff ?? "", m.cost != null ? String(m.cost).replace(".", ",") : ""].map(csvCell).join(";"));
    }
    for (const b of s.balances) {
      lines.push(["", `Небаланс: ${b.name}`, "", "", String(b.imbalance).replace(".", ","), b.unit, "",
        b.imbalancePct != null ? `${b.imbalancePct}%` : ""].map(csvCell).join(";"));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="meters-${range.from.slice(0, 7)}.csv"`);
    res.send("﻿" + lines.join("\r\n"));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
