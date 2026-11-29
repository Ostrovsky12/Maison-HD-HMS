/**
 * HACCP API: overview, equipment and sensors, scheduled sanitation tasks,
 * brakerazh, cooking CCP, staff admission, labels, corrective actions,
 * printable journals and the CCP plan built from tech cards.
 *
 * `ingestRouter` is public (no login): sensors post readings to
 * /api/haccp/ingest/:key with a per-device secret key.
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { randomBytes } from "node:crypto";
import { pool } from "@workspace/db";
import { requireAuth } from "../lib/auth.js";
import { ensureKitchenSchema, saveConfigSection } from "../lib/kitchen.js";
import {
  EQUIPMENT_KINDS, JOURNALS, addLog, alertStaff, ensureHaccpSchema, escapeHtml, getHaccpSettings, ingestReading,
  openCorrective, parseSensorPayload, taskStatuses, userName,
} from "../lib/haccp.js";

const router = Router();
router.use(requireAuth);
const org = (req: any): number => req.user.organizationId;
const uid = (req: any): number | null => req.user?.userId ?? null;
const db = pool as any;

router.use(async (_req, res, next) => {
  try { await ensureKitchenSchema(db); await ensureHaccpSchema(db); next(); }
  catch (e: any) { res.status(500).json({ error: `Не вдалося підготувати журнали HACCP: ${e.message}` }); }
});

const KYIV_TODAY = `(NOW() AT TIME ZONE 'Europe/Kyiv')::date`;
const kyivDay = (col: string) => `((${col})::timestamptz AT TIME ZONE 'Europe/Kyiv')::date`;
const dayParam = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const photoOk = (p: unknown) => p === undefined || p === null || p === "" ||
  (typeof p === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(p) && p.length <= 1_500_000);
const newKey = () => randomBytes(18).toString("hex");

// ─── Overview ───────────────────────────────────────────────────────────────

router.get("/overview", async (req, res) => {
  try {
    const orgId = org(req);
    const { rows: equipment } = await db.query(
      `SELECT id, name, kind, location, min_temp, max_temp, last_temp, last_humidity, last_reading_at, excursion_started_at,
              alert_sent_at, offline_alert_sent_at, sensor_key IS NOT NULL AS has_sensor, offline_after_min
         FROM haccp_equipment WHERE organization_id = $1 AND is_active ORDER BY kind, name`, [orgId]);
    const now = Date.now();
    const eq = equipment.map((e: any) => {
      const stale = e.has_sensor && (!e.last_reading_at || now - new Date(e.last_reading_at).getTime() > Number(e.offline_after_min) * 60_000);
      const out = e.last_temp !== null && ((e.min_temp !== null && Number(e.last_temp) < Number(e.min_temp)) || (e.max_temp !== null && Number(e.last_temp) > Number(e.max_temp)));
      return { ...e, sensor_key: undefined, state: stale ? "offline" : out ? "out_of_range" : e.last_temp === null ? "no_data" : "ok" };
    });
    // Equipment without a sensor needs two manual readings a day.
    const { rows: manualToday } = await db.query(
      `SELECT equipment_id, COUNT(*)::int AS n FROM haccp_readings
        WHERE organization_id = $1 AND source <> 'sensor' AND ${kyivDay("recorded_at")} = ${KYIV_TODAY} GROUP BY equipment_id`, [orgId]);
    const manualMap = new Map(manualToday.map((r: any) => [Number(r.equipment_id), r.n]));
    const tasks = await taskStatuses(db, orgId);
    const brak = await brakerazhRows(orgId, null);
    const cooking = await cookingRows(orgId, null);
    const { rows: [counts] } = await db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM haccp_corrective_actions WHERE organization_id = $1 AND status = 'open') AS open_corrective,
         (SELECT COUNT(*)::int FROM fb_stock_batches WHERE organization_id = $1 AND status = 'active' AND quantity_left > 0
            AND expiry_date < ${KYIV_TODAY}) AS expired_batches,
         (SELECT COUNT(*)::int FROM fb_stock_batches WHERE organization_id = $1 AND status = 'active' AND quantity_left > 0
            AND expiry_date BETWEEN ${KYIV_TODAY} AND ${KYIV_TODAY} + 1) AS expiring_batches,
         (SELECT COUNT(*)::int FROM haccp_medbooks WHERE organization_id = $1 AND is_active AND valid_until <= ${KYIV_TODAY} + 14) AS medbooks_due,
         (SELECT COUNT(*)::int FROM haccp_logs WHERE organization_id = $1 AND journal = 'health' AND day = ${KYIV_TODAY}) AS health_today,
         (SELECT COUNT(*)::int FROM haccp_logs WHERE organization_id = $1 AND journal = 'incoming' AND day = ${KYIV_TODAY}) AS incoming_today`,
      [orgId]);
    res.json({
      equipment: eq.map((e: any) => ({ ...e, manual_today: manualMap.get(Number(e.id)) ?? 0 })),
      tasks: {
        total: tasks.length, done: tasks.filter((t: any) => t.done).length,
        overdue: tasks.filter((t: any) => t.overdue).map((t: any) => ({ id: t.id, title: t.title, zone: t.zone, due_at: t.due_at })),
      },
      brakerazh: { dishes: brak.length, pending: brak.filter((b: any) => !b.log).length },
      cooking: { dishes: cooking.length, pending: cooking.filter((c: any) => !c.logs.length).length },
      ...counts,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Equipment & sensors ────────────────────────────────────────────────────

router.get("/equipment", async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM haccp_equipment WHERE organization_id = $1 AND is_active ORDER BY kind, name`, [org(req)]);
    res.json({ equipment: rows, kinds: EQUIPMENT_KINDS });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

function equipmentFields(b: any) {
  const kind = EQUIPMENT_KINDS[b.kind] ? b.kind : "fridge";
  const def = EQUIPMENT_KINDS[kind];
  const min = b.min_temp === undefined ? def.min : numOrNull(b.min_temp);
  const max = b.max_temp === undefined ? def.max : numOrNull(b.max_temp);
  if (min !== null && max !== null && min > max) throw Object.assign(new Error("Мінімальна температура більша за максимальну"), { status: 400 });
  const alertRaw = parseInt(b.alert_after_min ?? 15);
  const alertAfter = Math.min(240, Math.max(0, Number.isFinite(alertRaw) ? alertRaw : 15));
  const offlineAfter = Math.min(1440, Math.max(10, parseInt(b.offline_after_min ?? 60) || 60));
  return { kind, min, max, alertAfter, offlineAfter };
}

router.post("/equipment", async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: "Вкажіть назву" });
    const f = equipmentFields(b);
    const { rows: [row] } = await db.query(
      `INSERT INTO haccp_equipment (organization_id, name, kind, location, min_temp, max_temp, sensor_key, alert_after_min, offline_after_min)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [org(req), String(b.name).slice(0, 200), f.kind, b.location || null, f.min, f.max, b.with_sensor ? newKey() : null, f.alertAfter, f.offlineAfter]);
    res.json({ equipment: row });
  } catch (e: any) { res.status(e.status || 500).json({ error: e.message }); }
});

router.patch("/equipment/:id", async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: [cur] } = await db.query(`SELECT * FROM haccp_equipment WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    if (!cur) return res.status(404).json({ error: "Не знайдено" });
    const f = equipmentFields({ ...cur, ...b });
    const { rows: [row] } = await db.query(
      `UPDATE haccp_equipment SET name = $1, kind = $2, location = $3, min_temp = $4, max_temp = $5, alert_after_min = $6, offline_after_min = $7,
              sensor_key = CASE WHEN $8::boolean IS NULL THEN sensor_key WHEN $8 THEN COALESCE(sensor_key, $9) ELSE NULL END
        WHERE id = $10 AND organization_id = $11 RETURNING *`,
      [b.name ? String(b.name).slice(0, 200) : cur.name, f.kind, b.location === undefined ? cur.location : b.location || null,
       f.min, f.max, f.alertAfter, f.offlineAfter, b.with_sensor === undefined ? null : !!b.with_sensor, newKey(), req.params.id, org(req)]);
    res.json({ equipment: row });
  } catch (e: any) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post("/equipment/:id/rotate-key", async (req, res) => {
  try {
    const { rows: [row] } = await db.query(
      `UPDATE haccp_equipment SET sensor_key = $1 WHERE id = $2 AND organization_id = $3 RETURNING *`, [newKey(), req.params.id, org(req)]);
    if (!row) return res.status(404).json({ error: "Не знайдено" });
    res.json({ equipment: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/equipment/:id", async (req, res) => {
  try {
    await db.query(`UPDATE haccp_equipment SET is_active = false, sensor_key = NULL WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Manual or probe reading (equipment without a sensor: morning and evening). */
router.post("/equipment/:id/readings", async (req, res) => {
  try {
    const temp = numOrNull(req.body?.temp_c);
    if (temp === null || temp < -60 || temp > 300) return res.status(400).json({ error: "Вкажіть температуру" });
    const { rows: [eq] } = await db.query(`SELECT * FROM haccp_equipment WHERE id = $1 AND organization_id = $2 AND is_active`, [req.params.id, org(req)]);
    if (!eq) return res.status(404).json({ error: "Не знайдено" });
    const r = await ingestReading(db, eq, temp, numOrNull(req.body?.humidity), req.body?.source === "probe" ? "probe" : "manual", new Date(), uid(req));
    res.json(r);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/equipment/:id/readings", async (req, res) => {
  try {
    const hours = Math.min(24 * 31, Math.max(1, parseInt(String(req.query.hours ?? "24")) || 24));
    const { rows } = await db.query(
      `SELECT temp_c, humidity, source, in_range, recorded_at, recorded_by_name FROM haccp_readings
        WHERE organization_id = $1 AND equipment_id = $2 AND recorded_at >= NOW() - make_interval(hours => $3)
        ORDER BY recorded_at LIMIT 5000`, [org(req), req.params.id, hours]);
    res.json({ readings: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Scheduled tasks: sanitation, pest control, fryer oil … ─────────────────

router.get("/tasks", async (req, res) => {
  try { res.json({ tasks: await taskStatuses(db, org(req)) }); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});

function taskFields(b: any) {
  const frequency = ["shift", "daily", "weekly", "monthly"].includes(b.frequency) ? b.frequency : "daily";
  const journal = ["sanitation", "pest", "fryer"].includes(b.journal) ? b.journal : "sanitation";
  const due = typeof b.due_time === "string" && /^\d{2}:\d{2}$/.test(b.due_time) ? b.due_time : "22:00";
  return { frequency, journal, due };
}

router.post("/tasks", async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.title) return res.status(400).json({ error: "Вкажіть назву" });
    const f = taskFields(b);
    const { rows: [row] } = await db.query(
      `INSERT INTO haccp_tasks (organization_id, journal, title, zone, frequency, due_time, instructions, chemicals, requires_photo, qr_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [org(req), f.journal, String(b.title).slice(0, 300), b.zone || null, f.frequency, f.due, b.instructions || null, b.chemicals || null,
       b.requires_photo === true, randomBytes(12).toString("hex")]);
    res.json({ task: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/tasks/:id", async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: [cur] } = await db.query(`SELECT * FROM haccp_tasks WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    if (!cur) return res.status(404).json({ error: "Не знайдено" });
    const f = taskFields({ ...cur, ...b, due_time: b.due_time ?? String(cur.due_time).slice(0, 5) });
    const { rows: [row] } = await db.query(
      `UPDATE haccp_tasks SET journal = $1, title = $2, zone = $3, frequency = $4, due_time = $5, instructions = $6, chemicals = $7, requires_photo = $8
        WHERE id = $9 AND organization_id = $10 RETURNING *`,
      [f.journal, b.title ? String(b.title).slice(0, 300) : cur.title, b.zone === undefined ? cur.zone : b.zone || null, f.frequency, f.due,
       b.instructions === undefined ? cur.instructions : b.instructions || null, b.chemicals === undefined ? cur.chemicals : b.chemicals || null,
       b.requires_photo === undefined ? cur.requires_photo : b.requires_photo === true, req.params.id, org(req)]);
    res.json({ task: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/tasks/:id", async (req, res) => {
  try {
    await db.query(`UPDATE haccp_tasks SET is_active = false WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** A task opened from the QR code on the zone. */
router.get("/tasks/by-token/:token", async (req, res) => {
  try {
    const tasks = await taskStatuses(db, org(req));
    const t = tasks.find((x: any) => x.qr_token === req.params.token);
    if (!t) return res.status(404).json({ error: "Завдання не знайдено" });
    res.json({ task: t });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/tasks/:id/done", async (req, res) => {
  try {
    const { notes, photo, chemicals, polar_pct, action } = req.body || {};
    if (!photoOk(photo)) return res.status(400).json({ error: "Фото має бути JPEG/PNG до 1 МБ" });
    const { rows: [t] } = await db.query(`SELECT * FROM haccp_tasks WHERE id = $1 AND organization_id = $2 AND is_active`, [req.params.id, org(req)]);
    if (!t) return res.status(404).json({ error: "Не знайдено" });
    if (t.requires_photo && !photo) return res.status(400).json({ error: "Для цього завдання потрібне фото результату" });
    const settings = await getHaccpSettings(db, org(req));
    const polar = numOrNull(polar_pct);
    const deviation = t.journal === "fryer" && polar !== null && polar > settings.fryer_polar_limit;
    const by = await userName(db, uid(req));
    const log = await addLog(db, org(req), {
      journal: t.journal, title: t.title, refType: "task", refId: t.id,
      data: { zone: t.zone, notes: notes || null, chemicals: chemicals || t.chemicals || null, photo: photo || null,
        polar_pct: polar, limit: t.journal === "fryer" ? settings.fryer_polar_limit : undefined, action: action || null },
      status: deviation ? "deviation" : "ok", userId: uid(req), userName: by,
    });
    if (deviation) {
      await openCorrective(db, org(req), { source: "fryer", logId: log.id, problem: `${t.title}: полярні сполуки ${polar}% > ${settings.fryer_polar_limit}%`, action: action || null });
      await alertStaff(db, org(req), `🍟 <b>${escapeHtml(t.title)}</b>: полярні сполуки ${polar}% — замініть олію.`);
    }
    await db.query(`UPDATE haccp_tasks SET last_done_at = NOW() WHERE id = $1`, [t.id]);
    res.json({ ok: true, log: { ...log, data: { ...log.data, photo: undefined } } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Brakerazh: dishes actually sold today ──────────────────────────────────

async function brakerazhRows(orgId: number, day: string | null) {
  const d = day ?? null;
  const { rows } = await db.query(
    `SELECT oi.item_id, fi.name, MIN(oi.created_at) AS first_at, SUM(oi.quantity)::numeric AS qty, MAX(rc.id) AS recipe_id,
            MAX(rc.output_weight) AS output_weight
       FROM fb_order_items oi
       JOIN fb_items fi ON fi.id = oi.item_id AND fi.organization_id = $1
       LEFT JOIN fb_recipe_cards rc ON rc.menu_item_id = fi.id AND rc.organization_id = $1 AND rc.is_active
      WHERE oi.organization_id = $1 AND COALESCE(oi.status::text, '') <> 'cancelled'
        AND ${kyivDay("oi.created_at")} = COALESCE($2::date, ${KYIV_TODAY})
        AND COALESCE(fi.item_type, 'dish') = 'dish'
      GROUP BY oi.item_id, fi.name ORDER BY MIN(oi.created_at)`, [orgId, d]);
  const { rows: logs } = await db.query(
    `SELECT * FROM haccp_logs WHERE organization_id = $1 AND journal = 'brakerazh' AND day = COALESCE($2::date, ${KYIV_TODAY})`, [orgId, d]);
  const byItem = new Map(logs.map((l: any) => [Number(l.ref_id), l]));
  return rows.map((r: any) => ({ ...r, qty: Number(r.qty), log: byItem.get(Number(r.item_id)) ?? null }));
}

router.get("/brakerazh", async (req, res) => {
  try { res.json({ dishes: await brakerazhRows(org(req), dayParam(req.query.day)) }); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/brakerazh", async (req, res) => {
  try {
    const { item_id, day, verdict, appearance, taste, temperature_c, notes, stop_item } = req.body || {};
    if (!item_id || !["allowed", "rejected"].includes(verdict)) return res.status(400).json({ error: "Страва і рішення (допущено / не допущено)" });
    const { rows: [item] } = await db.query(`SELECT id, name FROM fb_items WHERE id = $1 AND organization_id = $2`, [item_id, org(req)]);
    if (!item) return res.status(404).json({ error: "Страву не знайдено" });
    const d = dayParam(day);
    const { rows: [dup] } = await db.query(
      `SELECT id FROM haccp_logs WHERE organization_id = $1 AND journal = 'brakerazh' AND ref_id = $2 AND day = COALESCE($3::date, ${KYIV_TODAY})`,
      [org(req), item.id, d]);
    if (dup) return res.status(409).json({ error: "Бракераж цієї страви за день уже записано" });
    const by = await userName(db, uid(req));
    const log = await addLog(db, org(req), {
      journal: "brakerazh", title: item.name, refType: "fb_item", refId: item.id, day: d,
      data: { verdict, appearance: appearance || null, taste: taste || null, temperature_c: numOrNull(temperature_c), notes: notes || null,
        commission: (await getHaccpSettings(db, org(req))).responsible_name || by },
      status: verdict === "rejected" ? "deviation" : "ok", userId: uid(req), userName: by,
    });
    if (verdict === "rejected") {
      await openCorrective(db, org(req), { source: "brakerazh", logId: log.id, problem: `Бракераж: «${item.name}» не допущено до реалізації${notes ? ` — ${notes}` : ""}` });
      if (stop_item !== false) {
        await db.query(
          `UPDATE fb_items SET is_stop_list = true, stop_source = 'manual', stop_reason = 'Бракераж: не допущено', stopped_at = NOW(), stopped_by = $1
            WHERE id = $2 AND organization_id = $3`, [uid(req), item.id, org(req)]);
      }
      await alertStaff(db, org(req), `🍽 Бракераж: «${escapeHtml(item.name)}» не допущено${stop_item !== false ? " — страву поставлено в стоп-лист" : ""}.`);
    }
    res.json({ log });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Cooking CCP: core temperature from the tech card limit ─────────────────

async function cookingRows(orgId: number, day: string | null) {
  const { rows } = await db.query(
    `SELECT rc.id AS recipe_id, rc.name, rc.haccp_core_temp_c, rc.haccp_hold_minutes, rc.haccp_cool_to_c, rc.haccp_cool_minutes,
            fi.id AS item_id, SUM(oi.quantity)::numeric AS qty, MIN(oi.created_at) AS first_at
       FROM fb_recipe_cards rc
       JOIN fb_items fi ON fi.id = rc.menu_item_id AND fi.organization_id = rc.organization_id
       JOIN fb_order_items oi ON oi.item_id = fi.id AND oi.organization_id = rc.organization_id
        AND COALESCE(oi.status::text, '') <> 'cancelled' AND ${kyivDay("oi.created_at")} = COALESCE($2::date, ${KYIV_TODAY})
      WHERE rc.organization_id = $1 AND rc.is_active AND (rc.haccp_core_temp_c IS NOT NULL OR rc.haccp_cool_to_c IS NOT NULL)
      GROUP BY rc.id, fi.id ORDER BY MIN(oi.created_at)`, [orgId, day]);
  const { rows: logs } = await db.query(
    `SELECT * FROM haccp_logs WHERE organization_id = $1 AND journal = 'cooking' AND day = COALESCE($2::date, ${KYIV_TODAY}) ORDER BY recorded_at`, [orgId, day]);
  return rows.map((r: any) => ({ ...r, qty: Number(r.qty), logs: logs.filter((l: any) => Number(l.ref_id) === Number(r.recipe_id)) }));
}

router.get("/cooking", async (req, res) => {
  try { res.json({ dishes: await cookingRows(org(req), dayParam(req.query.day)) }); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/cooking", async (req, res) => {
  try {
    const { recipe_id, temp_c, stage, action, day } = req.body || {};
    const t = numOrNull(temp_c);
    if (!recipe_id || t === null) return res.status(400).json({ error: "Техкарта і температура" });
    const { rows: [rc] } = await db.query(
      `SELECT id, name, haccp_core_temp_c, haccp_cool_to_c, haccp_cool_minutes FROM fb_recipe_cards WHERE id = $1 AND organization_id = $2`, [recipe_id, org(req)]);
    if (!rc) return res.status(404).json({ error: "Техкарту не знайдено" });
    const kind = stage === "cooling" ? "cooling" : stage === "holding" ? "holding" : "core";
    const settings = await getHaccpSettings(db, org(req));
    let limit: number | null = null, ok = true;
    if (kind === "core" && rc.haccp_core_temp_c !== null) { limit = Number(rc.haccp_core_temp_c); ok = t >= limit; }
    if (kind === "holding") { limit = settings.hot_holding_min; ok = t >= limit; }
    if (kind === "cooling" && rc.haccp_cool_to_c !== null) { limit = Number(rc.haccp_cool_to_c); ok = t <= limit; }
    const by = await userName(db, uid(req));
    const log = await addLog(db, org(req), {
      journal: "cooking", title: rc.name, refType: "recipe", refId: rc.id, day: dayParam(day),
      data: { stage: kind, temp_c: t, limit, cool_minutes: kind === "cooling" ? rc.haccp_cool_minutes : undefined, action: action || null },
      status: ok ? "ok" : "deviation", userId: uid(req), userName: by,
    });
    if (!ok) {
      const what = kind === "cooling" ? `охолодження до ${limit} °C` : kind === "holding" ? `гаряче утримання ≥ ${limit} °C` : `температура в товщі ≥ ${limit} °C`;
      await openCorrective(db, org(req), { source: "cooking", logId: log.id, problem: `«${rc.name}»: ${t} °C, вимога — ${what}`, action: action || null });
    }
    res.json({ log, ok, limit });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Staff: admission to the shift and medical books ────────────────────────

router.get("/health", async (req, res) => {
  try {
    const d = dayParam(req.query.day);
    const { rows: staff } = await db.query(
      `SELECT u.id, u.name, u.role FROM users u WHERE u.organization_id = $1 AND u.is_active ORDER BY u.name`, [org(req)]);
    const { rows: medbooks } = await db.query(`SELECT * FROM haccp_medbooks WHERE organization_id = $1 AND is_active ORDER BY full_name`, [org(req)]);
    const { rows: logs } = await db.query(
      `SELECT * FROM haccp_logs WHERE organization_id = $1 AND journal = 'health' AND day = COALESCE($2::date, ${KYIV_TODAY}) ORDER BY recorded_at`, [org(req), d]);
    res.json({ staff, medbooks, logs });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/health", async (req, res) => {
  try {
    const { user_id, full_name, symptoms_free, no_wounds, no_sick_contacts, notes } = req.body || {};
    let name = full_name ? String(full_name).slice(0, 200) : null;
    if (user_id) {
      const { rows: [u] } = await db.query(`SELECT name FROM users WHERE id = $1 AND organization_id = $2`, [user_id, org(req)]);
      if (!u) return res.status(404).json({ error: "Працівника не знайдено" });
      name = u.name;
    }
    if (!name) return res.status(400).json({ error: "Вкажіть працівника" });
    const { rows: med } = await db.query(
      `SELECT valid_until FROM haccp_medbooks WHERE organization_id = $1 AND is_active AND (user_id = $2 OR lower(full_name) = lower($3)) ORDER BY valid_until DESC NULLS LAST LIMIT 1`,
      [org(req), user_id || null, name]);
    const medValid = med[0]?.valid_until ? new Date(med[0].valid_until) >= new Date(new Date().toDateString()) : null;
    const admitted = symptoms_free === true && no_wounds === true && no_sick_contacts !== false && medValid !== false;
    const by = await userName(db, uid(req));
    const log = await addLog(db, org(req), {
      journal: "health", title: name, refType: user_id ? "user" : null, refId: user_id || null,
      data: { symptoms_free: symptoms_free === true, no_wounds: no_wounds === true, no_sick_contacts: no_sick_contacts !== false,
        medbook_valid: medValid, admitted, notes: notes || null },
      status: admitted ? "ok" : "deviation", userId: uid(req), userName: by,
    });
    if (!admitted) {
      const why = medValid === false ? "прострочена медична книжка" : "скарги на здоров'я / порізи";
      await openCorrective(db, org(req), { source: "health", logId: log.id, problem: `${name}: не допущено до роботи з продуктами (${why})` });
    }
    res.json({ log, admitted });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/medbooks", async (req, res) => {
  try {
    const { user_id, full_name, position, medbook_no, valid_until } = req.body || {};
    if (!full_name) return res.status(400).json({ error: "Вкажіть ПІБ" });
    const { rows: [row] } = await db.query(
      `INSERT INTO haccp_medbooks (organization_id, user_id, full_name, position, medbook_no, valid_until) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [org(req), user_id || null, String(full_name).slice(0, 200), position || null, medbook_no || null, dayParam(valid_until)]);
    res.json({ medbook: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/medbooks/:id", async (req, res) => {
  try {
    const { full_name, position, medbook_no, valid_until } = req.body || {};
    const { rows: [row] } = await db.query(
      `UPDATE haccp_medbooks SET full_name = COALESCE($1, full_name), position = COALESCE($2, position), medbook_no = COALESCE($3, medbook_no),
              valid_until = COALESCE($4::date, valid_until) WHERE id = $5 AND organization_id = $6 RETURNING *`,
      [full_name || null, position || null, medbook_no || null, dayParam(valid_until), req.params.id, org(req)]);
    if (!row) return res.status(404).json({ error: "Не знайдено" });
    res.json({ medbook: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/medbooks/:id", async (req, res) => {
  try {
    await db.query(`UPDATE haccp_medbooks SET is_active = false WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Labels for semi-finished products ──────────────────────────────────────

router.post("/labels", async (req, res) => {
  try {
    const { recipe_id, name, quantity, unit, copies } = req.body || {};
    let title = name ? String(name).slice(0, 200) : null;
    let hours: number | null = numOrNull(req.body?.shelf_life_hours);
    let storage: string | null = null;
    if (recipe_id) {
      const { rows: [rc] } = await db.query(
        `SELECT name, shelf_life_hours, storage_days, storage_temp FROM fb_recipe_cards WHERE id = $1 AND organization_id = $2`, [recipe_id, org(req)]);
      if (!rc) return res.status(404).json({ error: "Техкарту не знайдено" });
      title = rc.name;
      hours = hours ?? (rc.shelf_life_hours ?? (rc.storage_days !== null ? Math.round(Number(rc.storage_days) * 24) : null));
      storage = rc.storage_temp;
    }
    if (!title) return res.status(400).json({ error: "Вкажіть продукт" });
    if (!hours || hours <= 0) return res.status(400).json({ error: "Вкажіть термін зберігання (години) у техкарті або на етикетці" });
    const made = new Date();
    const useBy = new Date(made.getTime() + hours * 3_600_000);
    const by = await userName(db, uid(req));
    const log = await addLog(db, org(req), {
      journal: "labeling", title, refType: recipe_id ? "recipe" : null, refId: recipe_id || null,
      data: { quantity: numOrNull(quantity), unit: unit || null, made_at: made.toISOString(), use_by: useBy.toISOString(), storage, copies: Number(copies) || 1 },
      userId: uid(req), userName: by,
    });
    res.json({ label: { id: log.id, title, quantity: numOrNull(quantity), unit: unit || null, made_at: made.toISOString(), use_by: useBy.toISOString(), storage, by } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Generic manual entry (fryer oil, pest control, other) ──────────────────

router.post("/logs", async (req, res) => {
  try {
    const { journal, title, data, status, day } = req.body || {};
    if (!JOURNALS[journal] || ["incoming", "temperature", "brakerazh", "cooking", "health", "corrective"].includes(journal)) {
      return res.status(400).json({ error: "Для цього журналу є окрема форма" });
    }
    if (!title) return res.status(400).json({ error: "Вкажіть назву запису" });
    if (data && !photoOk(data.photo)) return res.status(400).json({ error: "Фото має бути JPEG/PNG до 1 МБ" });
    const log = await addLog(db, org(req), {
      journal, title: String(title).slice(0, 300), data: data && typeof data === "object" ? data : {}, day: dayParam(day),
      status: status === "deviation" ? "deviation" : "ok", userId: uid(req), userName: await userName(db, uid(req)),
    });
    if (log.status === "deviation") await openCorrective(db, org(req), { source: journal, logId: log.id, problem: `${JOURNALS[journal]}: ${title}` });
    res.json({ log });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Corrective actions ─────────────────────────────────────────────────────

router.get("/corrective", async (req, res) => {
  try {
    const status = req.query.status === "resolved" ? "resolved" : req.query.status === "all" ? null : "open";
    const { rows } = await db.query(
      `SELECT ca.*, e.name AS equipment_name FROM haccp_corrective_actions ca
         LEFT JOIN haccp_equipment e ON e.id = ca.equipment_id
        WHERE ca.organization_id = $1 AND ($2::text IS NULL OR ca.status = $2) ORDER BY ca.created_at DESC LIMIT 300`, [org(req), status]);
    res.json({ actions: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/corrective/:id", async (req, res) => {
  try {
    const { action } = req.body || {};
    if (!action || String(action).trim().length < 3) return res.status(400).json({ error: "Опишіть, що зроблено" });
    const by = await userName(db, uid(req));
    const { rows: [row] } = await db.query(
      `UPDATE haccp_corrective_actions SET action = $1, status = 'resolved', resolved_by = $2, resolved_by_name = $3, resolved_at = NOW()
        WHERE id = $4 AND organization_id = $5 RETURNING *`, [String(action).slice(0, 2000), uid(req), by, req.params.id, org(req)]);
    if (!row) return res.status(404).json({ error: "Не знайдено" });
    res.json({ action: row });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Printable journals ─────────────────────────────────────────────────────

router.get("/journal/:journal", async (req, res) => {
  try {
    const journal = req.params.journal;
    if (!JOURNALS[journal]) return res.status(404).json({ error: "Невідомий журнал" });
    const from = dayParam(req.query.from) ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const to = dayParam(req.query.to) ?? new Date().toISOString().slice(0, 10);
    if (journal === "corrective") {
      const { rows } = await db.query(
        `SELECT ca.*, e.name AS equipment_name FROM haccp_corrective_actions ca LEFT JOIN haccp_equipment e ON e.id = ca.equipment_id
          WHERE ca.organization_id = $1 AND ${kyivDay("ca.created_at")} BETWEEN $2::date AND $3::date ORDER BY ca.created_at`, [org(req), from, to]);
      return res.json({ journal, title: JOURNALS[journal], from, to, rows });
    }
    if (journal === "temperature") {
      // Per device and day: min / max and the readings closest to 09:00 and 18:00, plus deviations.
      const { rows } = await db.query(
        `WITH r AS (
           SELECT e.id AS equipment_id, e.name, e.min_temp, e.max_temp, ${kyivDay("hr.recorded_at")} AS day, hr.temp_c, hr.in_range, hr.source,
                  hr.recorded_by_name, (hr.recorded_at AT TIME ZONE 'Europe/Kyiv') AS local_at
             FROM haccp_readings hr JOIN haccp_equipment e ON e.id = hr.equipment_id
            WHERE hr.organization_id = $1 AND ${kyivDay("hr.recorded_at")} BETWEEN $2::date AND $3::date)
         SELECT equipment_id, name, min_temp, max_temp, day, MIN(temp_c) AS t_min, MAX(temp_c) AS t_max,
                (ARRAY_AGG(temp_c ORDER BY ABS(EXTRACT(EPOCH FROM (local_at - (day + time '09:00'))))))[1] AS t_morning,
                (ARRAY_AGG(temp_c ORDER BY ABS(EXTRACT(EPOCH FROM (local_at - (day + time '18:00'))))))[1] AS t_evening,
                COUNT(*)::int AS readings, COUNT(*) FILTER (WHERE NOT in_range)::int AS out_of_range,
                BOOL_OR(source = 'sensor') AS automatic,
                STRING_AGG(DISTINCT recorded_by_name, ', ') AS recorded_by
           FROM r GROUP BY equipment_id, name, min_temp, max_temp, day ORDER BY day, name`, [org(req), from, to]);
      return res.json({ journal, title: JOURNALS[journal], from, to, rows });
    }
    const { rows } = await db.query(
      `SELECT id, title, day, data - 'photo' AS data, (data ? 'photo' AND data->>'photo' IS NOT NULL) AS has_photo, status,
              recorded_by_name, recorded_at
         FROM haccp_logs WHERE organization_id = $1 AND journal = $2 AND day BETWEEN $3::date AND $4::date ORDER BY recorded_at`,
      [org(req), journal, from, to]);
    res.json({ journal, title: JOURNALS[journal], from, to, rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/logs/:id/photo", async (req, res) => {
  try {
    const { rows: [r] } = await db.query(`SELECT data->>'photo' AS photo FROM haccp_logs WHERE id = $1 AND organization_id = $2`, [req.params.id, org(req)]);
    if (!r?.photo) return res.status(404).json({ error: "Немає фото" });
    res.json({ photo: r.photo });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── HACCP plan from tech cards ─────────────────────────────────────────────

router.get("/plan", async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT rc.id, rc.name, rc.is_semi_finished, rc.haccp_core_temp_c, rc.haccp_hold_minutes, rc.haccp_cool_to_c, rc.haccp_cool_minutes,
              rc.haccp_hazards, rc.storage_temp, rc.storage_days, rc.shelf_life_hours, rc.allergens,
              STRING_AGG(DISTINCT i.name, ', ') AS ingredients
         FROM fb_recipe_cards rc
         LEFT JOIN fb_recipe_card_items rci ON rci.recipe_id = rc.id
         LEFT JOIN fb_ingredients i ON i.id = rci.ingredient_id AND i.organization_id = rc.organization_id
        WHERE rc.organization_id = $1 AND rc.is_active GROUP BY rc.id ORDER BY rc.is_semi_finished DESC, rc.name`, [org(req)]);
    const hazardsFor = (ing: string) => {
      const s = (ing || "").toLowerCase();
      const out: string[] = [];
      if (/кур|м'яс|мяс|свин|ялов|фарш|індич|качк/.test(s)) out.push("Б: сальмонела, кампілобактер — недостатня термообробка");
      if (/риб|лосос|тунец|кревет|мід|устриц/.test(s)) out.push("Б: лістерія, віруси; Х: гістамін");
      if (/яйц|майонез/.test(s)) out.push("Б: сальмонела (сирі яйця)");
      if (/молок|верш|сир|йогурт|кефір/.test(s)) out.push("Б: лістерія — порушення холодового ланцюга");
      if (/рис|картопл|паст|макарон/.test(s)) out.push("Б: Bacillus cereus — повільне охолодження");
      if (/зелен|салат|овоч|ягод/.test(s)) out.push("Б: E. coli — недостатнє миття");
      return out;
    };
    res.json({
      plan: rows.map((r: any) => {
        const ccp: string[] = [];
        if (r.haccp_core_temp_c !== null) ccp.push(`ККТ термообробка: ≥ ${Number(r.haccp_core_temp_c)} °C у товщі${r.haccp_hold_minutes ? `, ${r.haccp_hold_minutes} хв` : ""}`);
        if (r.haccp_cool_to_c !== null) ccp.push(`ККТ охолодження: до ${Number(r.haccp_cool_to_c)} °C за ${r.haccp_cool_minutes ?? "—"} хв`);
        return {
          ...r,
          hazards: r.haccp_hazards ? [r.haccp_hazards] : hazardsFor(r.ingredients),
          ccp,
          monitoring: ccp.length ? "Щуп-термометр, кожна партія; запис у журналі термообробки" : "Контроль постачальника та зберігання (ПДП)",
          corrective: ccp.length ? "Догріти до критичної межі; якщо неможливо — утилізувати й записати" : "—",
          missing_ccp: !ccp.length && hazardsFor(r.ingredients).some(h => /термооброб|охолодж/.test(h)),
        };
      }),
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Settings and quick start ───────────────────────────────────────────────

router.get("/settings", async (req, res) => {
  try { res.json({ settings: await getHaccpSettings(db, org(req)), journals: JOURNALS, kinds: EQUIPMENT_KINDS }); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.put("/settings", async (req, res) => {
  try {
    const cur = await getHaccpSettings(db, org(req));
    const b = req.body || {};
    const next = {
      telegram_alerts: b.telegram_alerts === undefined ? cur.telegram_alerts : b.telegram_alerts === true,
      responsible_name: b.responsible_name === undefined ? cur.responsible_name : String(b.responsible_name || "").slice(0, 200),
      fryer_polar_limit: Number(b.fryer_polar_limit) > 0 ? Number(b.fryer_polar_limit) : cur.fryer_polar_limit,
      digest_hour: Number.isInteger(b.digest_hour) && b.digest_hour >= 0 && b.digest_hour <= 23 ? b.digest_hour : cur.digest_hour,
      hot_holding_min: Number(b.hot_holding_min) > 0 ? Number(b.hot_holding_min) : cur.hot_holding_min,
    };
    await saveConfigSection(db, org(req), "haccp", next);
    res.json({ settings: next });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Typical restaurant schedule so a venue starts with a working set (each item editable). */
router.post("/quick-start", async (req, res) => {
  try {
    const orgId = org(req);
    const { rows: [has] } = await db.query(
      `SELECT (SELECT COUNT(*) FROM haccp_tasks WHERE organization_id = $1 AND is_active)::int AS tasks,
              (SELECT COUNT(*) FROM haccp_equipment WHERE organization_id = $1 AND is_active)::int AS equipment`, [orgId]);
    const tasks = [
      ["sanitation", "Миття та дезінфекція робочих поверхонь", "Гарячий цех", "shift", "23:00"],
      ["sanitation", "Миття та дезінфекція обробних дощок і ножів", "Холодний цех", "shift", "23:00"],
      ["sanitation", "Санобробка холодильного обладнання", "Кухня", "weekly", "22:00"],
      ["sanitation", "Генеральне прибирання кухні", "Кухня", "weekly", "23:00"],
      ["sanitation", "Миття посуду та контроль температури води посудомийки", "Мийна", "daily", "23:00"],
      ["sanitation", "Санобробка санвузлів персоналу", "Санвузол", "daily", "20:00"],
      ["pest", "Огляд пасток і слідів шкідників", "Склад", "weekly", "12:00"],
      ["pest", "Дезінсекція / дератизація (акт підрядника)", "Заклад", "monthly", "12:00"],
      ["fryer", "Контроль олії у фритюрниці", "Гарячий цех", "daily", "16:00"],
    ];
    let createdTasks = 0, createdEquipment = 0;
    if (!has.tasks) {
      for (const [journal, title, zone, frequency, due] of tasks) {
        await db.query(
          `INSERT INTO haccp_tasks (organization_id, journal, title, zone, frequency, due_time, qr_token) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [orgId, journal, title, zone, frequency, due, randomBytes(12).toString("hex")]);
        createdTasks++;
      }
    }
    if (!has.equipment) {
      for (const [name, kind] of [["Холодильник гарячого цеху", "fridge"], ["Холодильник холодного цеху", "fridge"], ["Морозильна камера", "freezer"], ["Барний холодильник", "bar_fridge"]]) {
        const def = EQUIPMENT_KINDS[kind];
        await db.query(
          `INSERT INTO haccp_equipment (organization_id, name, kind, min_temp, max_temp) VALUES ($1,$2,$3,$4,$5)`, [orgId, name, kind, def.min, def.max]);
        createdEquipment++;
      }
    }
    res.json({ created_tasks: createdTasks, created_equipment: createdEquipment });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;

// ─── Public sensor ingestion ────────────────────────────────────────────────

export const ingestRouter = Router();
const ingestLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });

async function ingest(req: any, res: any) {
  try {
    const key = String(req.params.key || "");
    if (!/^[a-f0-9]{36}$/.test(key)) return res.status(404).json({ error: "unknown sensor" });
    await ensureHaccpSchema(db);
    const { rows: [eq] } = await db.query(`SELECT * FROM haccp_equipment WHERE sensor_key = $1 AND is_active`, [key]);
    if (!eq) return res.status(404).json({ error: "unknown sensor" });
    const readings = parseSensorPayload(req.query, req.method === "POST" ? req.body : null);
    if (!readings.length) return res.status(400).json({ error: "no temperature in payload" });
    let last: any = null;
    const now = Date.now();
    for (const r of readings.sort((a, b) => (a.at?.getTime() ?? now) - (b.at?.getTime() ?? now))) {
      // Clock skew guard: readings from the future or older than a day are stored as "now".
      const at = r.at && r.at.getTime() <= now + 5 * 60_000 && r.at.getTime() >= now - 86_400_000 ? r.at : new Date();
      const { rows: [fresh] } = await db.query(`SELECT * FROM haccp_equipment WHERE id = $1`, [eq.id]);
      last = await ingestReading(db, fresh, r.temp, r.humidity, "sensor", at);
    }
    res.json({ ok: true, stored: readings.length, in_range: last?.in_range ?? null });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
}

ingestRouter.get("/:key", ingestLimit, ingest);
ingestRouter.post("/:key", ingestLimit, ingest);
