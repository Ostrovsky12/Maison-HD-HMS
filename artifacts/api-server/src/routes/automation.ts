import { Router } from "express";
import { db } from "@workspace/db";
import {
  automationRulesTable, automationLogsTable, upsellOffersTable,
  bookingsTable, unitsTable, propertiesTable,
  fbOrdersTable, fbTablesTable, spaAppointmentsTable,
} from "@workspace/db";
import { eq, and, desc, asc, ne, gte, lte, inArray, sql } from "drizzle-orm";
import { requireAuth } from "../lib/auth.js";
import { runRule, runScheduledRules } from "../lib/automation-runner.js";

const router = Router();
const getOrg = (req: any) => req.user?.organizationId;

// ─── Trigger labels ───────────────────────────────────────────────────────────
const TRIGGER_LABELS: Record<string, string> = {
  booking_created: "Нове бронювання",
  booking_confirmed: "Підтвердження бронювання",
  checkin_today: "Заїзд сьогодні",
  checkout_today: "Виїзд сьогодні",
  checkout_tomorrow: "Виїзд завтра",
  guest_birthday: "День народження гостя",
  payment_overdue: "Прострочена оплата",
  low_occupancy: "Низька завантаженість (<50%)",
  hk_task_pending: "Завдання HK очікує >2год",
  fb_order_ready: "Замовлення F&B готово",
  spa_appointment_today: "Запис SPA сьогодні",
  manual: "Ручний запуск",
};

const ACTION_LABELS: Record<string, string> = {
  send_inbox_message: "Повідомлення гостю (Inbox + Email)",
  send_guest_email:   "Email гостю (окремий лист)",
  send_guest_sms:     "SMS гостю",
  send_telegram:      "Telegram адміністратору",
  create_hk_task:     "Створити завдання Housekeeping",
  create_notification: "Сповіщення персоналу",
  upsell_spa:         "Пропозиція: SPA",
  upsell_fb:          "Пропозиція: F&B / доставка",
  upsell_upgrade:     "Пропозиція: апгрейд номера",
  send_email:         "Email гостю (застарілий синонім)",
  webhook_call:       "Webhook виклик",
};

// ─── Seed demo rules ─────────────────────────────────────────────────────────

// ─── GET /rules ───────────────────────────────────────────────────────────────
router.get("/rules", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const rules = await db.select().from(automationRulesTable)
      .where(eq(automationRulesTable.organizationId, orgId))
      .orderBy(desc(automationRulesTable.isActive), asc(automationRulesTable.createdAt));
    res.json({ rules, triggerLabels: TRIGGER_LABELS, actionLabels: ACTION_LABELS });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── POST /rules ──────────────────────────────────────────────────────────────
router.post("/rules", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { name, description, trigger, conditions, actions } = req.body;
    const [rule] = await db.insert(automationRulesTable).values({
      organizationId: orgId, name, description, trigger, conditions, actions, isActive: true,
    }).returning();
    res.json({ rule });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── PATCH /rules/:id ─────────────────────────────────────────────────────────
router.patch("/rules/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const updates: any = { ...req.body, updatedAt: new Date() };
    const [rule] = await db.update(automationRulesTable).set(updates)
      .where(and(eq(automationRulesTable.id, parseInt(req.params.id)), eq(automationRulesTable.organizationId, orgId)))
      .returning();
    res.json({ rule });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── DELETE /rules/:id ────────────────────────────────────────────────────────
router.delete("/rules/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    await db.delete(automationRulesTable)
      .where(and(eq(automationRulesTable.id, parseInt(req.params.id)), eq(automationRulesTable.organizationId, orgId)));
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── POST /rules/:id/run — execute rule (real) ────────────────────────────────
router.post("/rules/:id/run", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const ruleId = parseInt(req.params.id);
    const { bookingId } = req.body || {};
    const result = await runRule(ruleId, orgId, bookingId ? parseInt(bookingId) : undefined);
    if (!result.ok && result.message === "Правило не знайдено") return res.status(404).json({ error: result.message });
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── POST /run-scheduled — run all active time-based rules for today ─────────
router.post("/run-scheduled", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const result = await runScheduledRules(orgId);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /logs ────────────────────────────────────────────────────────────────
router.get("/logs", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { limit = 50, status } = req.query;
    let conditions: any[] = [eq(automationLogsTable.organizationId, orgId)];
    if (status && status !== "all") conditions.push(eq(automationLogsTable.status, status as any));
    const logs = await db.select().from(automationLogsTable)
      .where(and(...conditions))
      .orderBy(desc(automationLogsTable.triggeredAt))
      .limit(parseInt(limit as string));
    res.json({ logs });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /stats ───────────────────────────────────────────────────────────────
router.get("/stats", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const [rules, logs, upsells] = await Promise.all([
      db.select({ id: automationRulesTable.id, isActive: automationRulesTable.isActive, runCount: automationRulesTable.runCount })
        .from(automationRulesTable).where(eq(automationRulesTable.organizationId, orgId)),
      db.select({ status: automationLogsTable.status })
        .from(automationLogsTable).where(eq(automationLogsTable.organizationId, orgId)),
      db.select({ status: upsellOffersTable.status })
        .from(upsellOffersTable).where(eq(upsellOffersTable.organizationId, orgId)),
    ]);
    res.json({
      totalRules: rules.length,
      activeRules: rules.filter(r => r.isActive).length,
      totalRuns: rules.reduce((s, r) => s + (r.runCount || 0), 0),
      logsSuccess: logs.filter(l => l.status === "success").length,
      logsFailed: logs.filter(l => l.status === "failed").length,
      logsSkipped: logs.filter(l => l.status === "skipped").length,
      upsellPending: upsells.filter(u => u.status === "pending").length,
      upsellAccepted: upsells.filter(u => u.status === "accepted").length,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /upsells ─────────────────────────────────────────────────────────────
router.get("/upsells", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const upsells = await db.select().from(upsellOffersTable)
      .where(eq(upsellOffersTable.organizationId, orgId))
      .orderBy(desc(upsellOffersTable.createdAt));
    res.json({ upsells });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── PATCH /upsells/:id ───────────────────────────────────────────────────────
router.patch("/upsells/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { status } = req.body;
    const [upsell] = await db.update(upsellOffersTable)
      .set({ status, respondedAt: new Date() })
      .where(and(eq(upsellOffersTable.id, parseInt(req.params.id)), eq(upsellOffersTable.organizationId, orgId)))
      .returning();
    res.json({ upsell });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;
