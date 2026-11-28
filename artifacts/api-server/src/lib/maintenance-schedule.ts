/**
 * Planned maintenance ("Графіки ТО"): fixed frequencies or a custom interval
 * in days (e.g. filters every 45 days). A background job turns a schedule into
 * an open request for the technician `advance_notice_days` before it is due,
 * once per cycle. Resolving that request closes the cycle and moves the next
 * date forward from the completion date.
 */
import type { Queryable } from "./document-numbering.js";

export const FREQUENCY_DAYS: Record<string, number> = {
  daily: 1, weekly: 7, biweekly: 14, monthly: 30, quarterly: 91, semiannual: 182, annual: 365,
};
const FREQUENCY_INTERVAL: Record<string, string> = {
  daily: "1 day", weekly: "7 days", biweekly: "14 days", monthly: "1 month",
  quarterly: "3 months", semiannual: "6 months", annual: "1 year",
};

/** Postgres interval for a schedule: custom days win over the named frequency. */
export function scheduleInterval(s: { frequency?: string | null; interval_days?: number | null }): string {
  const days = Number(s.interval_days);
  if (Number.isInteger(days) && days > 0) return `${days} days`;
  return FREQUENCY_INTERVAL[s.frequency ?? "monthly"] ?? "1 month";
}

export function validateIntervalDays(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3650) return "invalid";
  return n;
}

export const MAINTENANCE_SCHEDULE_STATEMENTS: string[] = [
  `ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS interval_days INTEGER`,
  `ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS open_request_id INTEGER`,
  `ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS last_generated_at TIMESTAMPTZ`,
  `ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS archived_by_user_id INTEGER`,
  `CREATE INDEX IF NOT EXISTS maintenance_schedules_due_idx ON maintenance_schedules (is_active, next_due_at)`,
  // The technical journal is append-only: history rows can't be edited or
  // removed through the app or by mistake in SQL.
  `CREATE OR REPLACE FUNCTION maintenance_logs_append_only() RETURNS trigger AS $$
   BEGIN
     IF current_setting('maison.allow_log_purge', true) = 'on' THEN
       RETURN COALESCE(OLD, NEW);
     END IF;
     RAISE EXCEPTION 'maintenance_logs is append-only (%)', TG_OP USING ERRCODE = 'insufficient_privilege';
   END $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS maintenance_logs_append_only ON maintenance_logs`,
  `CREATE TRIGGER maintenance_logs_append_only BEFORE UPDATE OR DELETE ON maintenance_logs
     FOR EACH ROW EXECUTE FUNCTION maintenance_logs_append_only()`,
];

type Log = { info?: (o: any, m: string) => void; warn: (o: any, m: string) => void };

/**
 * Creates the request for every active schedule whose notice window has
 * started and whose current cycle has no open request yet. Safe to run
 * concurrently (row locks + SKIP LOCKED) and repeatedly.
 */
export async function generateDueMaintenance(
  pool: { connect: () => Promise<Queryable & { release: () => void }> } & Queryable,
  opts: { now?: Date; orgId?: number; log?: Log; notify?: boolean } = {},
): Promise<number[]> {
  const created: number[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT ms.* FROM maintenance_schedules ms
        WHERE ms.is_active = TRUE AND ms.next_due_at IS NOT NULL
          AND ms.next_due_at - make_interval(days => COALESCE(ms.advance_notice_days, 3)) <= $1
          AND ($2::int IS NULL OR ms.organization_id = $2)
          AND (ms.open_request_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM maintenance_requests mr
                 WHERE mr.id = ms.open_request_id AND mr.status::text NOT IN ('resolved', 'cancelled')))
        ORDER BY ms.next_due_at
        FOR UPDATE OF ms SKIP LOCKED`,
      [opts.now ?? new Date(), opts.orgId ?? null],
    );
    for (const s of rows) {
      const ins = await client.query(
        `INSERT INTO maintenance_requests (
           organization_id, property_id, unit_id, title, description, category, priority, status,
           assigned_to_user_id, recurring_schedule_id, estimated_duration_min, estimated_cost, vendor_name, due_date, tags)
         VALUES ($1, $2, $3, $4, $5, $6, 'medium', 'open', $7, $8, $9, $10, $11, $12, $13::jsonb)
         RETURNING id`,
        [s.organization_id, s.property_id, s.unit_id, `[ТО] ${s.title}`, s.description, s.category,
          s.assigned_to_user_id, s.id, s.estimated_duration_min, s.estimated_cost, s.vendor_name, s.next_due_at,
          JSON.stringify(["планове ТО"])],
      );
      const requestId = ins.rows[0].id;
      await client.query(
        `INSERT INTO maintenance_logs (request_id, user_id, action, new_status, note)
         VALUES ($1, NULL, 'created', 'open', $2)`,
        [requestId, `Створено автоматично за графіком ТО «${s.title}» (до ${new Date(s.next_due_at).toLocaleDateString("uk-UA")})`],
      );
      await client.query(
        `UPDATE maintenance_schedules SET open_request_id = $2, last_generated_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [s.id, requestId],
      );
      created.push(requestId);
      (s as any)._requestId = requestId;
    }
    await client.query("COMMIT");
    if (opts.notify !== false && rows.length) {
      // Lazy import: department-notify pulls in push/auth, which must not load
      // when pilot-schema (and this module) is imported by migration tooling.
      const { notifyDepartment, notifyUsers } = await import("./department-notify.js");
      for (const s of rows) {
        const n = {
          type: "maintenance" as const, title: "🗓 Планове ТО",
          message: `${s.title}: до ${new Date(s.next_due_at).toLocaleDateString("uk-UA")}`, url: "/tech",
        };
        const p = s.assigned_to_user_id
          ? notifyUsers(pool, s.organization_id, [s.assigned_to_user_id], n)
          : notifyDepartment(pool, s.organization_id, "maintenance", n);
        await p.catch((err) => opts.log?.warn({ err: err?.message, scheduleId: s.id }, "planned maintenance notification failed"));
      }
    }
    return created;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * A request created from a schedule was resolved (or cancelled): close the
 * cycle; the next date counts from the completion.
 */
export async function closeScheduleCycle(db: Queryable, orgId: number, requestId: number) {
  const { rows } = await db.query(
    `SELECT mr.status::text AS status, ms.id AS schedule_id, ms.frequency::text AS frequency, ms.interval_days
       FROM maintenance_requests mr JOIN maintenance_schedules ms ON ms.id = mr.recurring_schedule_id
      WHERE mr.id = $1 AND mr.organization_id = $2 AND ms.organization_id = $2`,
    [requestId, orgId],
  );
  const r = rows[0];
  if (!r || !["resolved", "cancelled"].includes(r.status)) return null;
  const interval = scheduleInterval(r);
  const upd = await db.query(
    `UPDATE maintenance_schedules SET
        open_request_id = NULL,
        last_performed_at = CASE WHEN $3 = 'resolved' THEN NOW() ELSE last_performed_at END,
        next_due_at = CASE WHEN $3 = 'resolved' THEN NOW() + $2::interval ELSE next_due_at + $2::interval END,
        updated_at = NOW()
      WHERE id = $1 AND (open_request_id = $4 OR open_request_id IS NULL)
      RETURNING next_due_at`,
    [r.schedule_id, interval, r.status, requestId],
  );
  return upd.rows[0]?.next_due_at ?? null;
}

let timer: NodeJS.Timeout | null = null;

export function startMaintenanceScheduler(pool: Parameters<typeof generateDueMaintenance>[0], log: Log, everyMs = 15 * 60_000) {
  if (timer) return;
  const tick = () => {
    generateDueMaintenance(pool, { log })
      .then((ids) => { if (ids.length) log.info?.({ count: ids.length }, "planned maintenance requests created"); })
      .catch((err) => log.warn({ err: err?.message }, "maintenance scheduler failed"));
  };
  setTimeout(tick, 30_000).unref();
  timer = setInterval(tick, everyMs);
  timer.unref();
}
