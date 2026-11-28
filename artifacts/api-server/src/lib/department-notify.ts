/**
 * Routing of operational events between departments.
 *
 * Before: check-in/out notifications went to the employee who pressed the
 * button, push went either to one assignee or to the whole organization.
 * Now an event goes to the roles that act on it:
 *   checkout → housekeeping     cleaned → reception     repair done → author
 *   room out of order / back in service → reception
 * Each recipient gets an in-app notification, a web push and a live
 * WebSocket event scoped to the organization.
 */
import { sendPushToUsers } from "../routes/push.js";
import { broadcastToOrganization } from "./ws-broadcaster.js";
import type { Queryable } from "./document-numbering.js";

export type Department = "housekeeping" | "reception" | "maintenance" | "management";

/** Roles that receive a department's events. Managers see everything operational. */
export const DEPARTMENT_ROLES: Record<Department, string[]> = {
  housekeeping: ["housekeeping", "manager"],
  reception: ["reception", "manager"],
  maintenance: ["technician", "manager"],
  management: ["owner", "manager"],
};

export type DeptNotification = {
  type: "checkout" | "housekeeping" | "maintenance" | "alert" | "checkin";
  title: string;
  message: string;
  bookingId?: number | null;
  url?: string;
  priority?: "low" | "normal" | "high" | "critical";
};

export type NotifyDeps = {
  push?: (userIds: number[], payload: object) => Promise<void>;
  broadcast?: (orgId: number, event: object) => void;
};

async function deliver(db: Queryable, orgId: number, userIds: number[], n: DeptNotification, audience: object, deps: NotifyDeps) {
  const ids = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length) {
    await db.query(
      `INSERT INTO notifications (user_id, booking_id, type, title, message, priority)
       SELECT u.id, $3, $4, $5, $6, $7 FROM users u
       WHERE u.id = ANY($1::int[]) AND u.organization_id = $2`,
      [ids, orgId, n.bookingId ?? null, n.type, n.title, n.message, n.priority ?? "normal"],
    );
    await (deps.push ?? sendPushToUsers)(ids, {
      title: n.title, body: n.message, icon: "/favicon.svg", badge: "/favicon.svg", data: { url: n.url ?? "/" },
    }).catch(() => {});
  }
  (deps.broadcast ?? broadcastToOrganization)(orgId, {
    type: "department_notification", ...audience, title: n.title, message: n.message, url: n.url ?? null,
  });
  return ids;
}

/** Active users of the organization with one of the department's roles. */
export async function departmentUserIds(db: Queryable, orgId: number, department: Department): Promise<number[]> {
  const { rows } = await db.query(
    `SELECT id FROM users WHERE organization_id = $1 AND role::text = ANY($2::text[]) AND (is_active IS NULL OR is_active = true)`,
    [orgId, DEPARTMENT_ROLES[department]],
  );
  return rows.map((r: any) => Number(r.id));
}

export async function notifyDepartment(
  db: Queryable, orgId: number, department: Department, n: DeptNotification,
  opts: { excludeUserId?: number | null } & NotifyDeps = {},
): Promise<number[]> {
  const ids = (await departmentUserIds(db, orgId, department)).filter((id) => id !== opts.excludeUserId);
  return deliver(db, orgId, ids, n, { department, roles: DEPARTMENT_ROLES[department] }, opts);
}

export async function notifyUsers(db: Queryable, orgId: number, userIds: number[], n: DeptNotification, deps: NotifyDeps = {}): Promise<number[]> {
  return deliver(db, orgId, userIds, n, { userIds }, deps);
}

/** Never let a notification failure break the business action. */
export function fireAndLog(p: Promise<unknown>, log: { warn: (o: any, m: string) => void }, what: string) {
  p.catch((err) => log.warn({ err: err?.message ?? String(err) }, `${what} failed`));
}

// ── Room state transitions used by housekeeping and maintenance ─────────────

const CLEANING_TYPES = ["cleaning", "deep_cleaning", "linen_change", "check"];

/**
 * A cleaning task was completed/verified: when no other cleaning task of the
 * unit is still open, the room becomes "clean" and reception is told it is ready.
 */
export async function onCleaningDone(db: Queryable, orgId: number, taskId: number, actorId: number | null, deps: NotifyDeps = {}) {
  const { rows } = await db.query(
    `SELECT ht.unit_id, ht.task_type::text AS task_type, u.name AS unit_name
     FROM housekeeping_tasks ht JOIN units u ON u.id = ht.unit_id JOIN properties p ON p.id = u.property_id
     WHERE ht.id = $1 AND p.organization_id = $2`,
    [taskId, orgId],
  );
  const task = rows[0];
  if (!task || !CLEANING_TYPES.includes(task.task_type ?? "cleaning")) return { roomReady: false };
  const open = await db.query(
    `SELECT 1 FROM housekeeping_tasks
     WHERE unit_id = $1 AND id <> $2 AND status::text IN ('pending', 'in_progress')
       AND COALESCE(task_type::text, 'cleaning') = ANY($3::text[]) LIMIT 1`,
    [task.unit_id, taskId, CLEANING_TYPES],
  );
  if (open.rows.length) return { roomReady: false };
  await db.query(`UPDATE units SET housekeeping_status = 'clean', updated_at = NOW() WHERE id = $1`, [task.unit_id]);
  await notifyDepartment(db, orgId, "reception", {
    type: "housekeeping", title: "Номер готовий", message: `${task.unit_name}: прибирання завершено, номер готовий до заселення`,
    url: "/housekeeping",
  }, { excludeUserId: actorId, ...deps });
  return { roomReady: true, unitId: task.unit_id };
}

/** Recompute out-of-order state of a unit from its open blocking repair requests. */
export async function syncUnitOutOfOrder(db: Queryable, orgId: number, unitId: number | null, actorId: number | null, deps: NotifyDeps = {}) {
  if (!unitId) return null;
  const unit = await db.query(
    `SELECT u.id, u.name, u.status::text AS status FROM units u JOIN properties p ON p.id = u.property_id
     WHERE u.id = $1 AND p.organization_id = $2`,
    [unitId, orgId],
  );
  if (!unit.rows.length) return null;
  const blocking = await db.query(
    `SELECT 1 FROM maintenance_requests WHERE organization_id = $1 AND unit_id = $2 AND blocks_room = true
       AND status::text NOT IN ('resolved', 'cancelled') AND archived_at IS NULL LIMIT 1`,
    [orgId, unitId],
  );
  const { name, status } = unit.rows[0];
  if (blocking.rows.length && status === "active") {
    await db.query(`UPDATE units SET status = 'maintenance', updated_at = NOW() WHERE id = $1`, [unitId]);
    await notifyDepartment(db, orgId, "reception", {
      type: "maintenance", priority: "high", title: "Номер не продається",
      message: `${name}: ремонт, номер знято з продажу до виконання заявки`, url: "/maintenance",
    }, { excludeUserId: actorId, ...deps });
    return "out_of_order";
  }
  if (!blocking.rows.length && status === "maintenance") {
    await db.query(`UPDATE units SET status = 'active', updated_at = NOW() WHERE id = $1`, [unitId]);
    await notifyDepartment(db, orgId, "reception", {
      type: "maintenance", title: "Номер знову в продажу", message: `${name}: ремонт завершено`, url: "/maintenance",
    }, { excludeUserId: actorId, ...deps });
    return "back_in_service";
  }
  return null;
}

/** A repair request was resolved: tell its author (and reception when a room is involved). */
export async function onRepairDone(db: Queryable, orgId: number, requestId: number, actorId: number | null, deps: NotifyDeps = {}) {
  const { rows } = await db.query(
    `SELECT mr.id, mr.title, mr.reported_by_user_id, mr.unit_id, mr.status::text AS status, mr.resolution_notes, u.name AS unit_name
     FROM maintenance_requests mr LEFT JOIN units u ON u.id = mr.unit_id
     WHERE mr.id = $1 AND mr.organization_id = $2`,
    [requestId, orgId],
  );
  const r = rows[0];
  if (!r) return;
  if (r.status === "resolved" && r.reported_by_user_id && r.reported_by_user_id !== actorId) {
    await notifyUsers(db, orgId, [r.reported_by_user_id], {
      type: "maintenance", title: "Заявку виконано",
      message: `${r.title}${r.unit_name ? ` (${r.unit_name})` : ""}${r.resolution_notes ? `: ${r.resolution_notes}` : ""}`,
      url: "/maintenance",
    }, deps);
  }
  await syncUnitOutOfOrder(db, orgId, r.unit_id, actorId, deps);
}
