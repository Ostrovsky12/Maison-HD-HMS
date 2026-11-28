/**
 * Server-side module entitlements.
 *
 * Until now modules were only hidden in the UI (app-layout.tsx); the API did
 * not check them, so a tenant without e.g. the F&B module could still call
 * /api/fb/* directly. `requireModule()` closes that gap.
 *
 * Source of truth (unchanged storage, backward compatible):
 *   organizations.enabled_modules (jsonb)
 *     null / missing          → no restriction (all modules), as before
 *     ["fb", "spa", ...]      → whitelist
 *     { fb: false, spa: true, posterConfig: {...} }
 *                             → a module is off only when explicitly `false`
 *                               (form written by the super-admin panel; the
 *                               non-boolean keys such as posterConfig are
 *                               integration settings and are ignored here)
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { verifyToken } from "./auth.js";

export type ModuleSettings = unknown;

/** Sub-modules that cannot be on when their parent is off. */
const PARENT: Record<string, string> = {
  fb_pos: "fb",
  fb_warehouse: "fb",
  fb_analytics: "fb",
};

export function isModuleEnabled(settings: ModuleSettings, moduleKey: string): boolean {
  const parent = PARENT[moduleKey];
  if (parent && !isModuleEnabled(settings, parent)) return false;
  if (settings === null || settings === undefined) return true;
  if (Array.isArray(settings)) return settings.includes(moduleKey);
  if (typeof settings === "object") return (settings as Record<string, unknown>)[moduleKey] !== false;
  return true;
}

const CACHE_TTL_MS = 30_000;
const cache = new Map<number, { at: number; settings: ModuleSettings }>();

export function invalidateEntitlements(orgId?: number) {
  if (orgId === undefined) cache.clear();
  else cache.delete(orgId);
}

export async function getOrgModuleSettings(orgId: number): Promise<ModuleSettings> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.settings;
  const result: any = await db.execute(sql`SELECT enabled_modules FROM organizations WHERE id = ${orgId}`);
  const settings = result?.rows?.[0]?.enabled_modules ?? null;
  cache.set(orgId, { at: Date.now(), settings });
  return settings;
}

/**
 * Router-level guard: `router.use("/fb", requireModule("fb"), fbRouter)`.
 *
 * Only staff tokens are checked. Requests without a staff token pass through
 * untouched so public endpoints inside the same router (QR menu, guest
 * portal, webhooks) keep working and the route's own auth still applies.
 * super_admin is never restricted.
 */
export function requireModule(...moduleKeys: string[]) {
  return async (req: any, res: any, next: any) => {
    const header = req.headers?.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return next();
    let payload: any;
    try {
      payload = verifyToken(header.substring(7));
    } catch {
      return next(); // invalid token: let the route's requireAuth answer 401
    }
    if (!payload || payload.role === "super_admin") return next();
    const orgId = Number(payload.organizationId);
    if (!Number.isInteger(orgId) || orgId <= 0) return next();
    try {
      const settings = await getOrgModuleSettings(orgId);
      const missing = moduleKeys.find(key => !isModuleEnabled(settings, key));
      if (missing) {
        res.status(403).json({
          error: "ModuleNotEnabled",
          module: missing,
          message: "Цей модуль не підключено для вашої організації",
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
