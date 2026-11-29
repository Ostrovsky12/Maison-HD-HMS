/**
 * HACCP (НАССР) journals kept by the system instead of by hand.
 *
 * Basis: Закон України № 771/97-ВР «Про основні принципи та вимоги до
 * безпечності та якості харчових продуктів» (ст. 20–21), наказ МАПП № 590
 * від 01.10.2012 (вимоги щодо розробки, впровадження та застосування
 * постійно діючих процедур, заснованих на принципах НАССР).
 *
 * Sources of entries:
 *  - incoming control  ← posting a stock receipt (batch, expiry, temperature);
 *  - temperature       ← wireless sensors (webhook) or a manual reading;
 *  - cooking (CCP)     ← core temperature for dishes whose tech card sets a limit;
 *  - brakerazh         ← dishes actually sold today (one decision per dish/day);
 *  - sanitation, pest  ← scheduled tasks ticked off (QR on the zone);
 *  - health            ← admission to the shift;
 *  - writeoff          ← spoiled / expired goods written off in the warehouse;
 *  - corrective        ← created automatically from every deviation.
 */
import type { Db } from "./kitchen.js";

export const JOURNALS: Record<string, string> = {
  incoming: "Журнал вхідного контролю сировини",
  temperature: "Журнал температурного режиму холодильного обладнання",
  cooking: "Журнал контролю термічної обробки (ККТ)",
  brakerazh: "Журнал бракеражу готової продукції",
  sanitation: "Журнал санітарної обробки",
  health: "Журнал здоров'я персоналу (допуск до роботи)",
  fryer: "Журнал використання фритюрних жирів",
  pest: "Журнал дезінсекції та дератизації",
  labeling: "Журнал маркування напівфабрикатів",
  writeoff: "Журнал утилізації непридатної продукції",
  corrective: "Журнал коригувальних дій",
};

export const EQUIPMENT_KINDS: Record<string, { label: string; min: number | null; max: number | null }> = {
  fridge: { label: "Холодильник", min: 0, max: 6 },
  freezer: { label: "Морозильна камера", min: -25, max: -18 },
  cold_room: { label: "Холодильна камера", min: 0, max: 4 },
  bar_fridge: { label: "Барний холодильник", min: 2, max: 8 },
  hot_holding: { label: "Мармит / гаряче утримання", min: 63, max: null },
  room: { label: "Склад сухих продуктів", min: 10, max: 25 },
  fryer: { label: "Фритюрниця", min: null, max: null },
};

let schemaReady: Promise<void> | null = null;

export function ensureHaccpSchema(db: Db): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS haccp_equipment (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, name VARCHAR(200) NOT NULL,
          kind VARCHAR(30) NOT NULL DEFAULT 'fridge', location TEXT,
          min_temp NUMERIC(5,1), max_temp NUMERIC(5,1),
          sensor_key VARCHAR(64) UNIQUE, alert_after_min INT NOT NULL DEFAULT 15, offline_after_min INT NOT NULL DEFAULT 60,
          is_active BOOLEAN NOT NULL DEFAULT true,
          last_temp NUMERIC(5,1), last_humidity NUMERIC(5,1), last_reading_at TIMESTAMPTZ,
          excursion_started_at TIMESTAMPTZ, alert_sent_at TIMESTAMPTZ, offline_alert_sent_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS haccp_readings (
          id BIGSERIAL PRIMARY KEY, organization_id INT NOT NULL, equipment_id INT NOT NULL,
          temp_c NUMERIC(5,1) NOT NULL, humidity NUMERIC(5,1), source VARCHAR(10) NOT NULL DEFAULT 'sensor',
          in_range BOOLEAN NOT NULL DEFAULT true, recorded_by INT, recorded_by_name TEXT,
          recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS idx_haccp_readings_eq ON haccp_readings (equipment_id, recorded_at DESC);
        CREATE INDEX IF NOT EXISTS idx_haccp_readings_org ON haccp_readings (organization_id, recorded_at DESC);
        CREATE TABLE IF NOT EXISTS haccp_logs (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, journal VARCHAR(30) NOT NULL, title TEXT NOT NULL,
          ref_type VARCHAR(30), ref_id INT, day DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Europe/Kyiv')::date),
          data JSONB NOT NULL DEFAULT '{}'::jsonb, status VARCHAR(12) NOT NULL DEFAULT 'ok',
          recorded_by INT, recorded_by_name TEXT, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS idx_haccp_logs_journal ON haccp_logs (organization_id, journal, recorded_at DESC);
        CREATE INDEX IF NOT EXISTS idx_haccp_logs_ref ON haccp_logs (organization_id, journal, ref_type, ref_id, day);
        CREATE TABLE IF NOT EXISTS haccp_tasks (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, journal VARCHAR(30) NOT NULL DEFAULT 'sanitation',
          title TEXT NOT NULL, zone TEXT, frequency VARCHAR(12) NOT NULL DEFAULT 'daily', due_time TIME NOT NULL DEFAULT '22:00',
          instructions TEXT, chemicals TEXT, requires_photo BOOLEAN NOT NULL DEFAULT false,
          qr_token VARCHAR(40) UNIQUE, is_active BOOLEAN NOT NULL DEFAULT true,
          last_done_at TIMESTAMPTZ, last_reminded_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS haccp_corrective_actions (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, source VARCHAR(20) NOT NULL, log_id INT, equipment_id INT,
          problem TEXT NOT NULL, action TEXT, status VARCHAR(12) NOT NULL DEFAULT 'open',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), resolved_by INT, resolved_by_name TEXT, resolved_at TIMESTAMPTZ);
        CREATE INDEX IF NOT EXISTS idx_haccp_ca_open ON haccp_corrective_actions (organization_id, status, created_at DESC);
        CREATE TABLE IF NOT EXISTS haccp_medbooks (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, user_id INT, full_name TEXT NOT NULL, position TEXT,
          medbook_no TEXT, valid_until DATE, is_active BOOLEAN NOT NULL DEFAULT true, last_reminded_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS haccp_state (
          organization_id INT PRIMARY KEY, last_digest_day DATE);
      `);
    })().catch(error => { schemaReady = null; throw error; });
  }
  return schemaReady;
}

export function resetHaccpSchemaCache() { schemaReady = null; }

const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
export { esc as escapeHtml };

export async function getHaccpSettings(db: Db, orgId: number) {
  try {
    const { rows } = await db.query(`SELECT data FROM fb_config_settings WHERE organization_id = $1 AND section = 'haccp' LIMIT 1`, [orgId]);
    const d = rows[0]?.data || {};
    return {
      telegram_alerts: d.telegram_alerts !== false,
      responsible_name: typeof d.responsible_name === "string" ? d.responsible_name : "",
      fryer_polar_limit: Number(d.fryer_polar_limit) > 0 ? Number(d.fryer_polar_limit) : 25,
      digest_hour: Number.isInteger(d.digest_hour) && d.digest_hour >= 0 && d.digest_hour <= 23 ? d.digest_hour : 8,
      hot_holding_min: Number(d.hot_holding_min) > 0 ? Number(d.hot_holding_min) : 63,
    };
  } catch {
    return { telegram_alerts: true, responsible_name: "", fryer_polar_limit: 25, digest_hour: 8, hot_holding_min: 63 };
  }
}

/** Alert to the venue's Telegram and to everyone online in the app. Never throws. */
export async function alertStaff(db: Db, orgId: number, text: string, event: Record<string, unknown> = {}) {
  try {
    const { broadcastToOrganization } = await import("./ws-broadcaster.js");
    broadcastToOrganization(orgId, { type: "haccp_alert", text, ...event });
  } catch { /* no realtime */ }
  try {
    const s = await getHaccpSettings(db, orgId);
    if (!s.telegram_alerts) return;
    const { sendTelegram } = await import("./notify.js");
    await sendTelegram(orgId, `🛡 <b>HACCP</b>\n${text}`);
  } catch { /* Telegram is optional */ }
}

export async function addLog(db: Db, orgId: number, e: {
  journal: string; title: string; refType?: string | null; refId?: number | null; day?: string | null;
  data?: Record<string, unknown>; status?: "ok" | "deviation" | "pending"; userId?: number | null; userName?: string | null; at?: Date | null;
}) {
  const { rows: [row] } = await db.query(
    `INSERT INTO haccp_logs (organization_id, journal, title, ref_type, ref_id, day, data, status, recorded_by, recorded_by_name, recorded_at)
     VALUES ($1,$2,$3,$4,$5,COALESCE($6::date, (NOW() AT TIME ZONE 'Europe/Kyiv')::date),$7::jsonb,$8,$9,$10,COALESCE($11, NOW())) RETURNING *`,
    [orgId, e.journal, e.title, e.refType ?? null, e.refId ?? null, e.day ?? null, JSON.stringify(e.data ?? {}),
     e.status ?? "ok", e.userId ?? null, e.userName ?? null, e.at ?? null]);
  return row;
}

export async function openCorrective(db: Db, orgId: number, e: { source: string; problem: string; logId?: number | null; equipmentId?: number | null; action?: string | null }) {
  const { rows: [row] } = await db.query(
    `INSERT INTO haccp_corrective_actions (organization_id, source, log_id, equipment_id, problem, action, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [orgId, e.source, e.logId ?? null, e.equipmentId ?? null, e.problem, e.action ?? null, e.action ? "resolved" : "open"]);
  return row;
}

export async function userName(db: Db, userId: number | null | undefined): Promise<string | null> {
  if (!userId) return null;
  try {
    const { rows } = await db.query(`SELECT name FROM users WHERE id = $1`, [userId]);
    return rows[0]?.name ?? null;
  } catch { return null; }
}

// ─── Incoming control (from stock receipts) ─────────────────────────────────

export interface IncomingCheck {
  receipt_item_id: number; ingredient_id: number | null; name: string; quantity: number; unit: string;
  batch_no: string | null; production_date: string | null; expiry_date: string | null; received_temp_c: number | null;
  storage_min: number | null; storage_max: number | null; quality_ok: boolean | null; quality_notes: string | null;
  problems: string[]; warnings: string[]; expired: boolean; deviation: boolean;
}

const isoDay = (v: unknown): string | null => {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};
const numOrNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** Checks a receipt line against storage conditions and expiry. Pure. */
export function assessIncoming(item: any, receiptDay: string): IncomingCheck {
  const expiry = isoDay(item.expiry_date), temp = numOrNull(item.received_temp_c);
  const min = numOrNull(item.storage_temp_min), max = numOrNull(item.storage_temp_max);
  const problems: string[] = [], warnings: string[] = [];
  const expired = !!expiry && expiry < receiptDay;
  if (expired) problems.push(`прострочено (до ${expiry})`);
  else if (expiry) {
    const days = Math.round((Date.parse(expiry) - Date.parse(receiptDay)) / 86_400_000);
    if (days <= 1) warnings.push(`термін придатності спливає ${days <= 0 ? "сьогодні" : "завтра"}`);
  }
  if (temp !== null) {
    if (max !== null && temp > max) problems.push(`температура ${temp} °C вище норми ${max} °C`);
    if (min !== null && temp < min) problems.push(`температура ${temp} °C нижче норми ${min} °C`);
  } else if (max !== null && max <= 8) {
    warnings.push("не виміряна температура охолодженого товару");
  }
  if (item.quality_ok === false) problems.push(`органолептика: ${item.quality_notes || "не відповідає"}`);
  return {
    receipt_item_id: Number(item.id), ingredient_id: item.ingredient_id ? Number(item.ingredient_id) : null, name: String(item.name || ""),
    quantity: Number(item.quantity) || 0, unit: String(item.receipt_unit || item.unit || ""),
    batch_no: item.batch_no || null, production_date: isoDay(item.production_date), expiry_date: expiry, received_temp_c: temp,
    storage_min: min, storage_max: max, quality_ok: item.quality_ok ?? null, quality_notes: item.quality_notes || null,
    problems, warnings, expired, deviation: problems.length > 0,
  };
}

/** Journal entries for a posted receipt; deviations accepted by the user get a corrective action. Runs inside the receipt transaction. */
export async function recordIncomingControl(db: Db, orgId: number, receipt: any, checks: IncomingCheck[], userId: number | null, accepted: boolean) {
  if (!checks.length) return;
  let supplier: string | null = null;
  if (receipt.supplier_id) {
    const { rows } = await db.query(`SELECT name FROM fb_suppliers WHERE id = $1 AND organization_id = $2`, [receipt.supplier_id, orgId]);
    supplier = rows[0]?.name ?? null;
  }
  const by = await userName(db, userId);
  const day = isoDay(receipt.receipt_date);
  for (const c of checks) {
    const log = await addLog(db, orgId, {
      journal: "incoming", title: c.name, refType: "receipt_item", refId: c.receipt_item_id, day,
      data: {
        receipt_id: receipt.id, receipt_no: receipt.receipt_no, supplier, quantity: c.quantity, unit: c.unit,
        batch_no: c.batch_no, production_date: c.production_date, expiry_date: c.expiry_date,
        received_temp_c: c.received_temp_c, storage: [c.storage_min, c.storage_max], quality_ok: c.quality_ok,
        problems: c.problems, warnings: c.warnings, decision: c.deviation ? (accepted ? "прийнято з відхиленням" : "не прийнято") : "прийнято",
      },
      status: c.deviation ? "deviation" : "ok", userId, userName: by,
    });
    if (c.deviation) {
      await openCorrective(db, orgId, {
        source: "incoming", logId: log.id,
        problem: `Приймання «${c.name}»${supplier ? ` від ${supplier}` : ""}: ${c.problems.join(", ")}`,
      });
    }
  }
}

// ─── Temperature readings ───────────────────────────────────────────────────

export function inRange(eq: { min_temp: unknown; max_temp: unknown }, temp: number) {
  const min = numOrNull(eq.min_temp), max = numOrNull(eq.max_temp);
  return (min === null || temp >= min) && (max === null || temp <= max);
}

/**
 * Stores a reading and tracks excursions: an alert goes out once the
 * temperature has stayed out of range for `alert_after_min` minutes (door
 * openings and defrost cycles do not spam), and again when it recovers.
 */
export async function ingestReading(db: Db, eq: any, temp: number, humidity: number | null, source: "sensor" | "manual" | "probe",
  at: Date = new Date(), userId: number | null = null) {
  const ok = inRange(eq, temp);
  const by = source === "sensor" ? null : await userName(db, userId);
  await db.query(
    `INSERT INTO haccp_readings (organization_id, equipment_id, temp_c, humidity, source, in_range, recorded_by, recorded_by_name, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [eq.organization_id, eq.id, temp, humidity, source, ok, userId, by, at]);
  return evaluateExcursion(db, eq, temp, humidity, source, at, userId, by, true);
}

/** Excursion state machine for the last known temperature (also run by the watcher without a new reading). */
export async function evaluateExcursion(db: Db, eq: any, temp: number, humidity: number | null, source: "sensor" | "manual" | "probe",
  at: Date, userId: number | null, by: string | null, fresh: boolean) {
  const ok = inRange(eq, temp);
  const wasOffline = !!eq.offline_alert_sent_at;
  let excursionStart: Date | null = eq.excursion_started_at ? new Date(eq.excursion_started_at) : null;
  let alertSent: Date | null = eq.alert_sent_at ? new Date(eq.alert_sent_at) : null;
  const range = `${eq.min_temp ?? "—"}…${eq.max_temp ?? "—"} °C`;
  if (!ok) {
    if (!excursionStart) excursionStart = at;
    const minutes = (at.getTime() - excursionStart.getTime()) / 60_000;
    // A manual or probe reading out of range is acted on at once.
    if (!alertSent && (minutes >= Number(eq.alert_after_min ?? 15) || source !== "sensor")) {
      alertSent = at;
      const log = await addLog(db, eq.organization_id, {
        journal: "temperature", title: eq.name, refType: "equipment", refId: eq.id, status: "deviation",
        data: { temp_c: temp, humidity, range: [eq.min_temp, eq.max_temp], since: excursionStart.toISOString(), source },
        userId, userName: by, at,
      });
      await openCorrective(db, eq.organization_id, {
        source: "temperature", logId: log.id, equipmentId: eq.id,
        problem: `${eq.name}: ${temp} °C поза нормою ${range}${source === "sensor" ? ` понад ${Math.max(1, Math.round(minutes))} хв` : ""}`,
      });
      await alertStaff(db, eq.organization_id,
        `🌡 <b>${esc(eq.name)}</b>: ${temp} °C — поза нормою ${esc(range)}.\nПеревірте двері, ущільнювач, перенесіть продукти та запишіть коригувальну дію.`,
        { equipment_id: eq.id, temp });
    }
  } else if (excursionStart) {
    if (alertSent) {
      await alertStaff(db, eq.organization_id, `✅ <b>${esc(eq.name)}</b>: температура в нормі (${temp} °C).`, { equipment_id: eq.id, temp });
    }
    excursionStart = null; alertSent = null;
  }
  if (!fresh) {
    await db.query(`UPDATE haccp_equipment SET excursion_started_at = $1, alert_sent_at = $2 WHERE id = $3`, [excursionStart, alertSent, eq.id]);
    return { in_range: ok, alert: !!alertSent && !ok };
  }
  await db.query(
    `UPDATE haccp_equipment SET last_temp = $1, last_humidity = $2, last_reading_at = $3,
            excursion_started_at = $4, alert_sent_at = $5, offline_alert_sent_at = NULL WHERE id = $6`,
    [temp, humidity, at, excursionStart, alertSent, eq.id]);
  if (wasOffline) await alertStaff(db, eq.organization_id, `📡 <b>${esc(eq.name)}</b>: датчик знову на зв'язку.`);
  // Manual readings are journal entries in their own right (twice a day by hand when there is no sensor).
  if (source !== "sensor" && ok) {
    await addLog(db, eq.organization_id, {
      journal: "temperature", title: eq.name, refType: "equipment", refId: eq.id, status: "ok",
      data: { temp_c: temp, humidity, range: [eq.min_temp, eq.max_temp], source }, userId, userName: by, at,
    });
  }
  return { in_range: ok, alert: !!alertSent && !ok };
}

/** Extracts temperature/humidity from the payloads of common sensors and gateways. */
export function parseSensorPayload(query: any, body: any): Array<{ temp: number; humidity: number | null; at: Date | null }> {
  const pick = (o: any, keys: string[]) => {
    for (const k of keys) {
      const v = o?.[k];
      if (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) return Number(v);
    }
    return null;
  };
  const one = (o: any) => {
    if (!o || typeof o !== "object") return null;
    // The Things Network (LoRaWAN), Home Assistant, Shelly H&T (Gen1 ?temp=&hum=, Gen2 tC), Tuya/Zigbee2MQTT.
    const src = o.uplink_message?.decoded_payload ?? o.decoded_payload ?? o.params?.["temperature:0"] ?? o;
    const temp = pick(src, ["temp", "temperature", "tC", "temp_c", "temperature_c", "TempC_SHT", "TempC_DS", "value"]);
    if (temp === null) return null;
    const humidity = pick(src, ["hum", "humidity", "rh", "Hum_SHT", "relative_humidity"]) ?? pick(o.params?.["humidity:0"] ?? {}, ["rh"]);
    const rawAt = o.at ?? o.ts ?? o.timestamp ?? o.time ?? o.received_at ?? o.uplink_message?.received_at;
    let at: Date | null = null;
    if (rawAt !== undefined && rawAt !== null) {
      const n = Number(rawAt);
      const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(rawAt));
      if (!Number.isNaN(d.getTime())) at = d;
    }
    return { temp, humidity, at };
  };
  const out: Array<{ temp: number; humidity: number | null; at: Date | null }> = [];
  if (body && Array.isArray(body.readings)) for (const r of body.readings.slice(0, 500)) { const x = one(r); if (x) out.push(x); }
  else { const x = one(body) ?? one(query); if (x) out.push(x); }
  // Plausible kitchen range only; reject sensor garbage.
  return out.filter(r => r.temp > -60 && r.temp < 300 && (r.humidity === null || (r.humidity >= 0 && r.humidity <= 100)));
}

// ─── Periodic watcher: offline sensors, overdue tasks, morning digest ───────

export const TASK_STATUS_SQL = `
  WITH now_local AS (SELECT (NOW() AT TIME ZONE 'Europe/Kyiv') AS t)
  SELECT tk.*,
    CASE tk.frequency WHEN 'weekly' THEN date_trunc('week', n.t) WHEN 'monthly' THEN date_trunc('month', n.t) ELSE date_trunc('day', n.t) END AS period_start,
    CASE tk.frequency WHEN 'weekly' THEN date_trunc('week', n.t) + interval '6 days' WHEN 'monthly' THEN date_trunc('month', n.t) + interval '1 month' - interval '1 day' ELSE date_trunc('day', n.t) END + tk.due_time AS due_at,
    (tk.last_done_at IS NOT NULL AND (tk.last_done_at AT TIME ZONE 'Europe/Kyiv') >=
      CASE tk.frequency WHEN 'weekly' THEN date_trunc('week', n.t) WHEN 'monthly' THEN date_trunc('month', n.t) ELSE date_trunc('day', n.t) END) AS done
  FROM haccp_tasks tk, now_local n
  WHERE tk.organization_id = $1 AND tk.is_active`;

export async function taskStatuses(db: Db, orgId: number) {
  const { rows } = await db.query(TASK_STATUS_SQL + ` ORDER BY tk.due_time, tk.id`, [orgId]);
  const nowLocal = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
  return rows.map((r: any) => ({ ...r, overdue: !r.done && new Date(r.due_at) < nowLocal }));
}

export async function watchOrg(db: Db, orgId: number) {
  // Sensors that stopped reporting.
  const { rows: offline } = await db.query(
    `UPDATE haccp_equipment SET offline_alert_sent_at = NOW()
      WHERE organization_id = $1 AND is_active AND sensor_key IS NOT NULL AND offline_alert_sent_at IS NULL
        AND COALESCE(last_reading_at, created_at) < NOW() - make_interval(mins => offline_after_min)
      RETURNING name, last_reading_at`, [orgId]);
  for (const e of offline) {
    await alertStaff(db, orgId, `📡 <b>${esc(e.name)}</b>: немає даних з датчика${e.last_reading_at ? " з " + new Date(e.last_reading_at).toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" }) : ""}. Перевірте батарею та Wi-Fi/шлюз; до відновлення записуйте температуру вручну.`);
  }
  // Out of range for a long time without new readings (sensor sends only on change).
  const { rows: stuck } = await db.query(
    `SELECT * FROM haccp_equipment WHERE organization_id = $1 AND is_active AND excursion_started_at IS NOT NULL AND alert_sent_at IS NULL
        AND excursion_started_at < NOW() - make_interval(mins => alert_after_min)`, [orgId]);
  for (const eq of stuck) {
    if (eq.last_temp === null) continue;
    await evaluateExcursion(db, eq, Number(eq.last_temp), eq.last_humidity === null ? null : Number(eq.last_humidity), "sensor", new Date(), null, null, false);
  }
  // Overdue tasks: one reminder per period.
  const tasks = await taskStatuses(db, orgId);
  for (const t of tasks) {
    if (!t.overdue) continue;
    if (t.last_reminded_at && new Date(t.last_reminded_at) >= new Date(t.due_at)) continue;
    const { rowCount } = await db.query(
      `UPDATE haccp_tasks SET last_reminded_at = NOW() WHERE id = $1 AND (last_reminded_at IS NULL OR last_reminded_at < $2)`, [t.id, t.due_at]);
    if (rowCount) await alertStaff(db, orgId, `🧽 Не виконано: <b>${esc(t.title)}</b>${t.zone ? ` (${esc(t.zone)})` : ""}.`);
  }
  // Morning digest: expiring stock, medical books, open corrective actions.
  const s = await getHaccpSettings(db, orgId);
  const local = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
  if (local.getHours() >= s.digest_hour) {
    const day = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
    const { rowCount } = await db.query(
      `INSERT INTO haccp_state (organization_id, last_digest_day) VALUES ($1, $2)
       ON CONFLICT (organization_id) DO UPDATE SET last_digest_day = EXCLUDED.last_digest_day
         WHERE haccp_state.last_digest_day IS NULL OR haccp_state.last_digest_day < EXCLUDED.last_digest_day`, [orgId, day]);
    if (rowCount) {
      const lines: string[] = [];
      const { rows: exp } = await db.query(
        `SELECT i.name, b.expiry_date, b.quantity_left, i.unit FROM fb_stock_batches b JOIN fb_ingredients i ON i.id = b.ingredient_id
          WHERE b.organization_id = $1 AND b.status = 'active' AND b.quantity_left > 0 AND b.expiry_date <= $2::date + 1
          ORDER BY b.expiry_date LIMIT 15`, [orgId, day]).catch(() => ({ rows: [] as any[] }));
      if (exp.length) lines.push("⏳ Термін придатності сьогодні/завтра або минув:\n" + exp.map((b: any) => `• ${esc(b.name)} — ${Number(b.quantity_left)} ${esc(b.unit)}, до ${isoDay(b.expiry_date)}`).join("\n"));
      const { rows: med } = await db.query(
        `SELECT full_name, valid_until FROM haccp_medbooks WHERE organization_id = $1 AND is_active AND valid_until <= $2::date + 14 ORDER BY valid_until`, [orgId, day]);
      if (med.length) lines.push("🩺 Медичні книжки:\n" + med.map((m: any) => `• ${esc(m.full_name)} — до ${isoDay(m.valid_until)}`).join("\n"));
      const { rows: [ca] } = await db.query(`SELECT COUNT(*)::int AS n FROM haccp_corrective_actions WHERE organization_id = $1 AND status = 'open'`, [orgId]);
      if (ca?.n) lines.push(`⚠️ Відкритих коригувальних дій: ${ca.n}`);
      if (lines.length) await alertStaff(db, orgId, lines.join("\n\n"));
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Starts the 5-minute HACCP watcher for every organisation with HACCP data. */
export function startHaccpWatcher(db: Db, log: (msg: string, err?: unknown) => void = () => {}) {
  if (timer) return;
  const tick = async () => {
    try {
      await ensureHaccpSchema(db);
      const { rows } = await db.query(
        `SELECT DISTINCT organization_id FROM (
           SELECT organization_id FROM haccp_equipment WHERE is_active
           UNION SELECT organization_id FROM haccp_tasks WHERE is_active
           UNION SELECT organization_id FROM haccp_medbooks WHERE is_active) o`);
      for (const r of rows) {
        try { await watchOrg(db, Number(r.organization_id)); } catch (e) { log(`haccp watcher org ${r.organization_id} failed`, e); }
      }
    } catch (e) { log("haccp watcher failed", e); }
  };
  timer = setInterval(tick, 5 * 60_000);
  timer.unref?.();
  setTimeout(tick, 30_000).unref?.();
}
