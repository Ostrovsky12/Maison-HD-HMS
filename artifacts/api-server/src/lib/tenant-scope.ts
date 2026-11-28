/**
 * Tenant scoping helpers.
 *
 * The recurring bug these helpers prevent:
 *
 *   .where(ids.length > 0 ? inArray(col, ids) : undefined)
 *
 * When a tenant has no properties/units yet, `ids` is empty and the filter is
 * silently dropped, so the query returns rows of *every* tenant. Use
 * `scopeIn()` instead: an empty id list matches nothing.
 *
 * Scope rules (same convention as routes/bookings.ts):
 *   - user with organizationId      → that organization only
 *   - super_admin without org       → everything (platform operator)
 *   - any other user without org    → nothing
 */
import { db } from "@workspace/db";
import { propertiesTable, unitsTable } from "@workspace/db/schema";
import { eq, inArray, sql } from "drizzle-orm";

export type TenantScope =
  | { kind: "org"; orgId: number }
  | { kind: "all" }
  | { kind: "none" };

export function resolveTenantScope(user: any): TenantScope {
  const orgId = Number(user?.organizationId);
  if (Number.isInteger(orgId) && orgId > 0) return { kind: "org", orgId };
  if (user?.role === "super_admin") return { kind: "all" };
  return { kind: "none" };
}

/** `inArray(column, ids)` that matches nothing (instead of everything) for an empty list. */
export function scopeIn(column: any, ids: readonly number[]) {
  return ids.length > 0 ? inArray(column, ids as number[]) : sql`false`;
}

export async function getOrgPropertyIds(orgId: number): Promise<number[]> {
  const rows = await db.select({ id: propertiesTable.id }).from(propertiesTable)
    .where(eq(propertiesTable.organizationId, orgId));
  return rows.map((r: any) => r.id);
}

export async function unitIdsForProperties(propIds: readonly number[]): Promise<number[]> {
  if (propIds.length === 0) return [];
  const rows = await db.select({ id: unitsTable.id }).from(unitsTable)
    .where(inArray(unitsTable.propertyId, propIds as number[]));
  return rows.map((r: any) => r.id);
}

export async function getOrgUnitIds(orgId: number): Promise<number[]> {
  return unitIdsForProperties(await getOrgPropertyIds(orgId));
}

/**
 * Property ids visible to the user, or `null` meaning "no restriction"
 * (super_admin without an organization). Never returns `null` for tenants.
 */
export async function visiblePropertyIds(user: any): Promise<number[] | null> {
  const scope = resolveTenantScope(user);
  if (scope.kind === "all") return null;
  if (scope.kind === "none") return [];
  return getOrgPropertyIds(scope.orgId);
}

/** Unit ids visible to the user, or `null` for "no restriction" (super_admin without org). */
export async function visibleUnitIds(user: any): Promise<number[] | null> {
  const scope = resolveTenantScope(user);
  if (scope.kind === "all") return null;
  if (scope.kind === "none") return [];
  return getOrgUnitIds(scope.orgId);
}

/** Condition for a column holding unit/property ids: no-op for `null`, match-nothing for `[]`. */
export function scopeCondition(column: any, ids: readonly number[] | null) {
  return ids === null ? undefined : scopeIn(column, ids);
}

/**
 * Express middleware (after requireAuth): rejects authenticated users that have
 * no organization unless they are a super_admin. Many routes use the pattern
 * `if (user.organizationId && !inOrg(...)) 403`, which silently lets an
 * org-less non-admin token through; mounting this guard closes that gap.
 */
export function requireTenantOrSuperAdmin(req: any, res: any, next: any): void {
  if (resolveTenantScope(req.user).kind === "none") {
    res.status(403).json({ error: "Forbidden", message: "No organization" });
    return;
  }
  next();
}
