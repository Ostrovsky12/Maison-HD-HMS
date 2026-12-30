import { Router } from "express";
import { db } from "@workspace/db";
import {
  rentalContractsTable, rentalPaymentsTable, rentalRequestsTable, unitsTable, propertiesTable,
} from "@workspace/db";
import { eq, and, desc, asc, sql, ne } from "drizzle-orm";
import { requireAuth } from "../lib/auth.js";

const router = Router();
const getOrg = (req: any) => req.user?.organizationId;

const MONTHS_UA = ["Січ","Лют","Бер","Кві","Тра","Чер","Лип","Сер","Вер","Жов","Лис","Гру"];


// ─── GET /stats ───────────────────────────────────────────────────────────────
router.get("/stats", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const [contracts, payments, requests] = await Promise.all([
      db.select({ id: rentalContractsTable.id, status: rentalContractsTable.status, monthlyRate: rentalContractsTable.monthlyRate })
        .from(rentalContractsTable).where(eq(rentalContractsTable.organizationId, orgId)),
      db.select({ id: rentalPaymentsTable.id, status: rentalPaymentsTable.status, amount: rentalPaymentsTable.amount })
        .from(rentalPaymentsTable).where(eq(rentalPaymentsTable.organizationId, orgId)),
      db.select({ id: rentalRequestsTable.id, status: rentalRequestsTable.status, priority: rentalRequestsTable.priority })
        .from(rentalRequestsTable).where(eq(rentalRequestsTable.organizationId, orgId)),
    ]);
    const active = contracts.filter(c => c.status === "active");
    const monthlyRevenue = active.reduce((s, c) => s + parseFloat(String(c.monthlyRate || 0)), 0);
    res.json({
      totalContracts: contracts.length,
      activeContracts: active.length,
      upcomingContracts: contracts.filter(c => c.status === "upcoming").length,
      monthlyRevenue,
      overduePayments: payments.filter(p => p.status === "overdue").length,
      pendingPayments: payments.filter(p => p.status === "pending").length,
      openRequests: requests.filter(r => r.status === "open").length,
      urgentRequests: requests.filter(r => r.priority === "high" && r.status !== "resolved").length,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /contracts ───────────────────────────────────────────────────────────
router.get("/contracts", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const contracts = await db.select({
      id: rentalContractsTable.id,
      contractNumber: rentalContractsTable.contractNumber,
      tenantName: rentalContractsTable.tenantName,
      tenantEmail: rentalContractsTable.tenantEmail,
      tenantPhone: rentalContractsTable.tenantPhone,
      startDate: rentalContractsTable.startDate,
      endDate: rentalContractsTable.endDate,
      monthlyRate: rentalContractsTable.monthlyRate,
      depositAmount: rentalContractsTable.depositAmount,
      depositPaid: rentalContractsTable.depositPaid,
      status: rentalContractsTable.status,
      notes: rentalContractsTable.notes,
      unitName: unitsTable.name,
      unitCategory: unitsTable.category,
    }).from(rentalContractsTable)
      .innerJoin(unitsTable, eq(rentalContractsTable.unitId, unitsTable.id))
      .where(eq(rentalContractsTable.organizationId, orgId))
      .orderBy(desc(rentalContractsTable.createdAt));
    res.json({ contracts });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── POST /contracts ──────────────────────────────────────────────────────────
router.post("/contracts", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { unitId, tenantName, tenantEmail, tenantPhone, tenantPassport, startDate, endDate, monthlyRate, depositAmount, notes } = req.body;
    const num = `РЕН-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 900 + 100)).padStart(3, "0")}`;
    const [contract] = await db.insert(rentalContractsTable).values({
      organizationId: orgId, unitId: parseInt(unitId),
      tenantName, tenantEmail, tenantPhone, tenantPassport,
      startDate, endDate: endDate || null,
      monthlyRate: String(monthlyRate), depositAmount: String(depositAmount || 0),
      status: new Date(startDate) <= new Date() ? "active" : "upcoming" as any,
      notes, contractNumber: num,
    }).returning();
    res.json({ contract });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── PATCH /contracts/:id ─────────────────────────────────────────────────────
const RENTAL_CONTRACT_STATUSES = ["upcoming", "active", "completed", "terminated"] as const;
router.patch("/contracts/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { status, notes, monthlyRate, depositAmount, endDate, tenantName, tenantPhone, tenantEmail } = req.body;
    // Allowlist: never spread req.body — only accept known safe fields
    const updates: Record<string, any> = { updatedAt: new Date() };
    if (status !== undefined) {
      if (!RENTAL_CONTRACT_STATUSES.includes(status)) {
        res.status(422).json({ error: `Invalid status "${status}". Allowed: ${RENTAL_CONTRACT_STATUSES.join(", ")}` });
        return;
      }
      updates.status = status;
    }
    if (notes !== undefined) updates.notes = notes;
    if (monthlyRate !== undefined) updates.monthlyRate = String(Number(monthlyRate));
    if (depositAmount !== undefined) updates.depositAmount = String(Number(depositAmount));
    if (endDate !== undefined) updates.endDate = endDate;
    if (tenantName !== undefined) updates.tenantName = tenantName;
    if (tenantPhone !== undefined) updates.tenantPhone = tenantPhone;
    if (tenantEmail !== undefined) updates.tenantEmail = tenantEmail;

    const [c] = await db.update(rentalContractsTable)
      .set(updates)
      .where(and(eq(rentalContractsTable.id, parseInt(req.params.id)), eq(rentalContractsTable.organizationId, orgId)))
      .returning();
    res.json({ contract: c });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /payments — all payments for org ────────────────────────────────────
router.get("/payments", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { contractId } = req.query;
    const cond: any[] = [eq(rentalPaymentsTable.organizationId, orgId)];
    if (contractId) cond.push(eq(rentalPaymentsTable.contractId, parseInt(contractId as string)));
    const payments = await db.select({
      id: rentalPaymentsTable.id,
      contractId: rentalPaymentsTable.contractId,
      periodYear: rentalPaymentsTable.periodYear,
      periodMonth: rentalPaymentsTable.periodMonth,
      amount: rentalPaymentsTable.amount,
      status: rentalPaymentsTable.status,
      dueDate: rentalPaymentsTable.dueDate,
      paidDate: rentalPaymentsTable.paidDate,
      paymentMethod: rentalPaymentsTable.paymentMethod,
      tenantName: rentalContractsTable.tenantName,
      unitName: unitsTable.name,
    }).from(rentalPaymentsTable)
      .innerJoin(rentalContractsTable, eq(rentalPaymentsTable.contractId, rentalContractsTable.id))
      .innerJoin(unitsTable, eq(rentalContractsTable.unitId, unitsTable.id))
      .where(and(...cond))
      .orderBy(desc(rentalPaymentsTable.periodYear), desc(rentalPaymentsTable.periodMonth));
    res.json({ payments, monthsUA: MONTHS_UA });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── PATCH /payments/:id ──────────────────────────────────────────────────────
const RENTAL_PAYMENT_STATUSES = ["pending", "paid", "overdue", "partial", "cancelled"] as const;
router.patch("/payments/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { status, amount, paidDate, paymentMethod, notes } = req.body;
    const updates: Record<string, any> = {};
    if (status !== undefined) {
      if (!RENTAL_PAYMENT_STATUSES.includes(status)) {
        res.status(422).json({ error: `Invalid payment status "${status}"` });
        return;
      }
      updates.status = status;
    }
    if (amount !== undefined) updates.amount = String(Number(amount));
    if (paidDate !== undefined) updates.paidDate = paidDate;
    if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod;
    if (notes !== undefined) updates.notes = notes;

    const [p] = await db.update(rentalPaymentsTable)
      .set(updates)
      .where(and(eq(rentalPaymentsTable.id, parseInt(req.params.id)), eq(rentalPaymentsTable.organizationId, orgId)))
      .returning();
    res.json({ payment: p });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── GET /requests ────────────────────────────────────────────────────────────
router.get("/requests", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const reqs = await db.select({
      id: rentalRequestsTable.id,
      contractId: rentalRequestsTable.contractId,
      title: rentalRequestsTable.title,
      description: rentalRequestsTable.description,
      priority: rentalRequestsTable.priority,
      status: rentalRequestsTable.status,
      createdAt: rentalRequestsTable.createdAt,
      resolvedAt: rentalRequestsTable.resolvedAt,
      tenantName: rentalContractsTable.tenantName,
      unitName: unitsTable.name,
    }).from(rentalRequestsTable)
      .innerJoin(rentalContractsTable, eq(rentalRequestsTable.contractId, rentalContractsTable.id))
      .innerJoin(unitsTable, eq(rentalContractsTable.unitId, unitsTable.id))
      .where(eq(rentalRequestsTable.organizationId, orgId))
      .orderBy(desc(rentalRequestsTable.createdAt));
    res.json({ requests: reqs });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── PATCH /requests/:id ──────────────────────────────────────────────────────
const RENTAL_REQUEST_STATUSES = ["open", "in_progress", "resolved", "cancelled"] as const;
router.patch("/requests/:id", requireAuth, async (req: any, res) => {
  try {
    const orgId = getOrg(req);
    const { status, title, description, priority, notes } = req.body;
    const updates: Record<string, any> = {};
    if (status !== undefined) {
      if (!RENTAL_REQUEST_STATUSES.includes(status)) {
        res.status(422).json({ error: `Invalid request status "${status}"` });
        return;
      }
      updates.status = status;
      if (status === "resolved") updates.resolvedAt = new Date();
    }
    if (title !== undefined) updates.title = title;
    if (description !== undefined) updates.description = description;
    if (priority !== undefined) updates.priority = priority;
    if (notes !== undefined) updates.notes = notes;

    const [r] = await db.update(rentalRequestsTable)
      .set(updates)
      .where(and(eq(rentalRequestsTable.id, parseInt(req.params.id)), eq(rentalRequestsTable.organizationId, orgId)))
      .returning();
    res.json({ request: r });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;
