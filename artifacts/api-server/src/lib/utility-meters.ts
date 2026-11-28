/**
 * Utility meters ("Показники лічильників"): water, electricity, gas, heat.
 * A meter belongs to a point (hotel, SPA, houses, restaurant, …) and may have
 * a parent "total" meter, so the hotel sees consumption per point and the gap
 * between the main meter and the sum of its sub-meters (losses / unmetered).
 *
 * Consumption is not stored: it is the difference between consecutive
 * readings (× multiplier), computed at query time, so a late or corrected
 * reading never leaves stale numbers behind. A reading marked `is_reset`
 * (meter replaced or rolled over) starts a new baseline.
 *
 * No auth/push imports here: pilot-schema (migration tooling) imports this.
 */
import type { Queryable } from "./document-numbering.js";

export const METER_RESOURCES = ["water", "hot_water", "electricity", "gas", "heat"] as const;
export const METER_POINTS = ["total", "hotel", "spa", "houses", "restaurant", "pool", "laundry", "kitchen", "other"] as const;
export const DEFAULT_UNIT: Record<string, string> = {
  water: "м³", hot_water: "м³", electricity: "кВт·год", gas: "м³", heat: "Гкал",
};

export const UTILITY_METER_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS utility_meters (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    parent_meter_id INTEGER REFERENCES utility_meters(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    resource VARCHAR(20) NOT NULL,
    point VARCHAR(30) NOT NULL DEFAULT 'other',
    unit VARCHAR(20) NOT NULL,
    serial_number TEXT,
    multiplier NUMERIC(12,4) NOT NULL DEFAULT 1,
    tariff NUMERIC(12,4),
    reading_interval_days INTEGER NOT NULL DEFAULT 30,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS utility_meters_org_idx ON utility_meters (organization_id, is_active)`,
  `CREATE TABLE IF NOT EXISTS meter_readings (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    meter_id INTEGER NOT NULL REFERENCES utility_meters(id) ON DELETE CASCADE,
    reading_date DATE NOT NULL,
    value NUMERIC(16,3) NOT NULL,
    is_reset BOOLEAN NOT NULL DEFAULT FALSE,
    photo_url TEXT,
    note TEXT,
    user_id INTEGER,
    corrected_by_user_id INTEGER,
    corrected_at TIMESTAMPTZ,
    previous_value NUMERIC(16,3),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS meter_readings_meter_date_uq ON meter_readings (meter_id, reading_date)`,
  `CREATE INDEX IF NOT EXISTS meter_readings_org_date_idx ON meter_readings (organization_id, reading_date)`,
];

export type ReadingCheck = { ok: true } | { ok: false; error: string; code: string };

/**
 * A reading must not be lower than the previous one or higher than the next
 * one (by date) unless it starts a new baseline (meter replaced / rolled over).
 */
export function checkReadingOrder(
  value: number,
  prev: { value: number; reading_date: string } | null,
  next: { value: number; reading_date: string; is_reset?: boolean } | null,
  isReset: boolean,
): ReadingCheck {
  if (!Number.isFinite(value) || value < 0) return { ok: false, code: "INVALID_VALUE", error: "Показник має бути невідʼємним числом" };
  if (!isReset && prev && value < Number(prev.value)) {
    return {
      ok: false, code: "LOWER_THAN_PREVIOUS",
      error: `Показник менший за попередній (${Number(prev.value)} на ${String(prev.reading_date).slice(0, 10)}). Якщо лічильник замінили — позначте «Новий лічильник / скидання».`,
    };
  }
  if (next && !next.is_reset && value > Number(next.value)) {
    return { ok: false, code: "HIGHER_THAN_NEXT", error: `Показник більший за наступний (${Number(next.value)} на ${String(next.reading_date).slice(0, 10)})` };
  }
  return { ok: true };
}

/** Readings with consumption since the previous reading (window over the meter's history). */
export const READINGS_WITH_CONSUMPTION_SQL = `
  SELECT r.*,
    CASE WHEN r.is_reset OR r.prev_value IS NULL THEN NULL
         ELSE ROUND((r.value - r.prev_value) * m.multiplier, 3) END AS consumption
  FROM (
    SELECT mr.*,
      LAG(mr.value) OVER w AS prev_value,
      LAG(mr.reading_date) OVER w AS prev_date
    FROM meter_readings mr
    WHERE mr.organization_id = $1
    WINDOW w AS (PARTITION BY mr.meter_id ORDER BY mr.reading_date)
  ) r
  JOIN utility_meters m ON m.id = r.meter_id`;

export type MeterSummaryRow = {
  id: number; name: string; resource: string; point: string; unit: string;
  parent_meter_id: number | null; tariff: number | null; consumption: number; readings: number;
};

/**
 * Consumption per meter for [from, to) plus, for each meter with sub-meters,
 * the imbalance: parent − Σ children (positive = losses / unmetered use).
 */
export async function meterSummary(db: Queryable, orgId: number, from: string, to: string) {
  const { rows } = await db.query(
    `WITH c AS (${READINGS_WITH_CONSUMPTION_SQL}
       WHERE r.reading_date >= $2::date AND r.reading_date < $3::date)
     SELECT m.id, m.name, m.resource, m.point, m.unit, m.parent_meter_id, m.tariff::float8 AS tariff,
       m.property_id, m.sort_order,
       COALESCE(SUM(c.consumption), 0)::float8 AS consumption,
       COUNT(c.id)::int AS readings
     FROM utility_meters m
     LEFT JOIN c ON c.meter_id = m.id
     WHERE m.organization_id = $1 AND m.is_active = TRUE
     GROUP BY m.id
     ORDER BY m.resource, m.parent_meter_id NULLS FIRST, m.sort_order, m.name`,
    [orgId, from, to],
  );
  const meters = rows as (MeterSummaryRow & { cost?: number | null })[];
  for (const m of meters) m.cost = m.tariff != null ? Math.round(m.consumption * m.tariff * 100) / 100 : null;
  const balances = meters
    .filter((p) => meters.some((c) => c.parent_meter_id === p.id))
    .map((p) => {
      const children = meters.filter((c) => c.parent_meter_id === p.id);
      const childSum = Math.round(children.reduce((a, c) => a + c.consumption, 0) * 1000) / 1000;
      const imbalance = Math.round((p.consumption - childSum) * 1000) / 1000;
      return {
        meterId: p.id, name: p.name, resource: p.resource, unit: p.unit,
        total: p.consumption, sumOfPoints: childSum, imbalance,
        imbalancePct: p.consumption > 0 ? Math.round((imbalance / p.consumption) * 1000) / 10 : null,
        points: children.map((c) => ({ meterId: c.id, name: c.name, point: c.point, consumption: c.consumption })),
      };
    });
  const byResource: Record<string, { unit: string; consumption: number; cost: number }> = {};
  for (const m of meters) {
    // Totals per resource count only top-level meters, so sub-meters are not double counted.
    if (m.parent_meter_id && meters.some((p) => p.id === m.parent_meter_id)) continue;
    const k = m.resource;
    byResource[k] ??= { unit: m.unit, consumption: 0, cost: 0 };
    byResource[k].consumption = Math.round((byResource[k].consumption + m.consumption) * 1000) / 1000;
    byResource[k].cost = Math.round((byResource[k].cost + (m.cost ?? 0)) * 100) / 100;
  }
  return { from, to, meters, balances, byResource };
}

/** Meters whose last reading is older than their reading interval (or never read). */
export async function metersDue(db: Queryable, orgId: number, now = new Date()) {
  const { rows } = await db.query(
    `SELECT m.id, m.name, m.resource, m.point, m.unit, m.reading_interval_days,
        last.reading_date::text AS last_reading_date, last.value::float8 AS last_value
       FROM utility_meters m
       LEFT JOIN LATERAL (
         SELECT reading_date, value FROM meter_readings r WHERE r.meter_id = m.id ORDER BY reading_date DESC LIMIT 1
       ) last ON TRUE
      WHERE m.organization_id = $1 AND m.is_active = TRUE
        AND (last.reading_date IS NULL OR last.reading_date <= ($2::date - make_interval(days => m.reading_interval_days)))
      ORDER BY m.resource, m.sort_order, m.name`,
    [orgId, now.toISOString().slice(0, 10)],
  );
  return rows;
}

export function monthRange(month: string | undefined, now = new Date()): { from: string; to: string } | null {
  const m = month ?? now.toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return null;
  const [y, mo] = m.split("-").map(Number);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  return { from: `${m}-01`, to: `${next}-01` };
}
