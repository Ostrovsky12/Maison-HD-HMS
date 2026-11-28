import { Router } from "express";
import { db } from "@workspace/db";
import { nightAuditsTable, bookingsTable } from "@workspace/db/schema";
import { eq, and, gte, lte, inArray, desc } from "drizzle-orm";
import { requireAuth } from "../lib/auth.js";
import { resolveTenantScope, getOrgUnitIds } from "../lib/tenant-scope.js";
import { getAuditLogs } from "../lib/audit.js";

const router = Router();

function clampLimit(raw: unknown, fallback: number, max = 200): number {
  const n = parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

router.get("/night", requireAuth, async (req, res) => {
  const user = (req as any).user;
  const limit = clampLimit(req.query.limit, 30);
  const scope = resolveTenantScope(user);
  if (scope.kind === "none") { res.status(403).json({ error: "Forbidden", message: "No organization" }); return; }

  const audits = await db.select().from(nightAuditsTable)
    .where(scope.kind === "org" ? eq(nightAuditsTable.organizationId, scope.orgId) : undefined)
    .orderBy(desc(nightAuditsTable.auditDate))
    .limit(limit);

  res.json(audits);
});

router.post("/night", requireAuth, async (req, res) => {
  const user = (req as any).user;
  const scope = resolveTenantScope(user);
  // A night audit always belongs to exactly one organization.
  if (scope.kind !== "org") { res.status(403).json({ error: "Forbidden", message: "Night audit requires an organization" }); return; }
  const orgId = scope.orgId;
  const { auditDate } = req.body || {};
  const targetDate = auditDate || new Date().toISOString().split("T")[0];

  const errors: string[] = [];
  const warnings: string[] = [];

  let totalUnits = 0;
  let occupiedUnits = 0;
  let totalGuests = 0;
  let newCheckins = 0;
  let checkouts = 0;
  let newBookings = 0;
  let cancellations = 0;
  let accommodationRevenue = 0;

  try {
    const unitIds = await getOrgUnitIds(orgId);
    totalUnits = unitIds.length;

    if (unitIds.length > 0) {
      const occupiedBookings = await db.select({
        id: bookingsTable.id,
        guestsCount: bookingsTable.guestsCount,
        totalAmount: bookingsTable.totalAmount,
        status: bookingsTable.status,
        checkIn: bookingsTable.checkIn,
        checkOut: bookingsTable.checkOut,
        createdAt: bookingsTable.createdAt,
      }).from(bookingsTable)
        .where(and(
          inArray(bookingsTable.unitId, unitIds),
          lte(bookingsTable.checkIn, targetDate),
          gte(bookingsTable.checkOut, targetDate)
        ));

      occupiedUnits = occupiedBookings.filter(b => ["checked_in", "confirmed"].includes(b.status)).length;
      totalGuests = occupiedBookings.reduce((sum, b) => sum + (b.guestsCount || 0), 0);
      accommodationRevenue = occupiedBookings
        .filter(b => b.status === "checked_in")
        .reduce((sum, b) => sum + parseFloat(b.totalAmount || "0"), 0);

      const checkinsToday = await db.select({ id: bookingsTable.id }).from(bookingsTable)
        .where(and(
          inArray(bookingsTable.unitId, unitIds),
          eq(bookingsTable.checkIn, targetDate),
          eq(bookingsTable.status, "checked_in")
        ));
      newCheckins = checkinsToday.length;

      const checkoutsToday = await db.select({ id: bookingsTable.id }).from(bookingsTable)
        .where(and(
          inArray(bookingsTable.unitId, unitIds),
          eq(bookingsTable.checkOut, targetDate)
        ));
      checkouts = checkoutsToday.length;

      const newBookingsToday = await db.select({ id: bookingsTable.id }).from(bookingsTable)
        .where(and(
          inArray(bookingsTable.unitId, unitIds),
          gte(bookingsTable.createdAt, new Date(targetDate + "T00:00:00")),
          lte(bookingsTable.createdAt, new Date(targetDate + "T23:59:59"))
        ));
      newBookings = newBookingsToday.length;

      const cancelledToday = await db.select({ id: bookingsTable.id }).from(bookingsTable)
        .where(and(
          inArray(bookingsTable.unitId, unitIds),
          eq(bookingsTable.status, "cancelled"),
          gte(bookingsTable.updatedAt, new Date(targetDate + "T00:00:00")),
          lte(bookingsTable.updatedAt, new Date(targetDate + "T23:59:59"))
        ));
      cancellations = cancelledToday.length;
    }
  } catch (err: any) {
    errors.push(`Audit error: ${err.message}`);
  }

  const occupancyRate = totalUnits > 0 ? (occupiedUnits / totalUnits) * 100 : 0;

  const [audit] = await db.insert(nightAuditsTable).values({
    organizationId: orgId,
    auditDate: targetDate,
    totalUnits,
    occupiedUnits,
    occupancyRate,
    totalRevenue: accommodationRevenue,
    accommodationRevenue,
    servicesRevenue: 0,
    totalGuests,
    newCheckins,
    checkouts,
    newBookings,
    cancellations,
    status: errors.length > 0 ? "failed" : "completed",
    performedById: user.userId ?? null,
    performedAt: new Date(),
    errors,
    warnings,
  }).returning();

  res.status(201).json(audit);
});

router.get("/logs", requireAuth, async (req, res) => {
  const user = (req as any).user;
  const { entityType, entityId, limit } = req.query;
  const scope = resolveTenantScope(user);
  // Platform operators must name the organization explicitly.
  const orgId = scope.kind === "org"
    ? scope.orgId
    : scope.kind === "all" ? parseInt(String(req.query.organizationId ?? ""), 10) : NaN;
  if (!Number.isInteger(orgId) || orgId <= 0) {
    res.status(scope.kind === "none" ? 403 : 400).json({ error: scope.kind === "none" ? "Forbidden" : "organizationId required" });
    return;
  }

  const { logs } = await getAuditLogs(orgId, {
    resourceType: entityType ? String(entityType) : undefined,
    resourceId: entityId ? String(entityId) : undefined,
    limit: clampLimit(limit, 50),
  });
  res.json(logs);
});

export default router;
