/**
 * Server-side module entitlements — the single source of truth for what a
 * tenant may use. The UI only displays what this returns.
 *
 * Model (organizations table):
 *   plan                 basic | pro | enterprise | pos   (the base package)
 *   module_addons        text[]  modules bought on top of the plan
 *   modules_disabled     text[]  modules switched off despite the plan
 *   modules_configured   boolean false = tenant not migrated yet → legacy rules
 *
 *   effective = (PLAN_MODULES[plan] ∪ module_addons) − modules_disabled,
 *               minus sub-modules whose parent is not effective.
 *
 * Legacy rules (modules_configured = false), kept so nothing changes for a
 * tenant until it is migrated: organizations.enabled_modules
 *   null → all modules; array → whitelist; object → off only when `false`.
 * `backfillModuleConfig()` converts legacy tenants at startup so that their
 * effective set stays exactly the same.
 *
 * enabled_modules is no longer read for module flags once a tenant is
 * configured; it only keeps integration settings (posterConfig).
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { verifyToken } from "./auth.js";

export type PlanKey = "basic" | "pro" | "enterprise" | "pos";

export interface ModuleDef {
  key: string;
  label: string;
  group: "core" | "operations" | "analytics" | "sales" | "comms" | "hospitality" | "advanced";
  /** Parent module (sub-feature of it). Implies a hard dependency. */
  parent?: string;
  /**
   * Hard dependencies: the module cannot work without them, so it is never
   * effective unless all of them are (checked transitively).
   */
  requires?: string[];
  /**
   * "One of" dependencies: each inner list must have at least one effective
   * module. Used for front-of-house tools that work with any till, e.g. QR
   * ordering needs Maison POS or an external POS (Poster).
   */
  requiresAny?: string[][];
  /** Soft dependencies: optional integrations (e.g. "charge to room"); informational only. */
  enhances?: string[];
  /** true = the API rejects calls when the module is off; false = UI-only for now. */
  apiEnforced: boolean;
}

export const MODULE_CATALOG: ModuleDef[] = [
  // Dependencies were derived from the code: a module "requires" another when
  // its routes are built on that module's tables (e.g. night audit counts
  // bookings); it "enhances" one when the link is optional (LEFT JOIN, e.g.
  // SPA charge to a room).
  { key: "pms",            label: "PMS: бронювання, шахматка, номери, тарифи, прибирання", group: "core", apiEnforced: true },
  { key: "maintenance",    label: "Технічна служба",           group: "operations",  apiEnforced: true, enhances: ["pms"] },
  { key: "night_audit",    label: "Нічний аудит",              group: "operations",  apiEnforced: true, requires: ["pms"] },
  { key: "analytics",      label: "Аналітика та KPI",          group: "analytics",   apiEnforced: true, enhances: ["pms", "fb"] },
  { key: "revenue",        label: "Revenue Management",        group: "analytics",   apiEnforced: true, requires: ["pms"] },
  { key: "accounting",     label: "Бухгалтерія",               group: "analytics",   apiEnforced: true, enhances: ["pms", "fb"] },
  { key: "booking_engine", label: "Онлайн-бронювання (сайт)",  group: "sales",       apiEnforced: true, requires: ["pms"] },
  { key: "ota",            label: "OTA канали",                group: "sales",       apiEnforced: true, requires: ["pms"] },
  { key: "rentals",        label: "Оренда / довге проживання", group: "sales",       apiEnforced: true, requires: ["pms"] },
  { key: "sales",          label: "Продажі & CRM",             group: "sales",       apiEnforced: true, requires: ["pms"] },
  { key: "inbox",          label: "Комунікації (Inbox)",       group: "comms",       apiEnforced: false, enhances: ["pms"] },
  { key: "guest_portal",   label: "Гостьовий портал",          group: "comms",       apiEnforced: false, requires: ["pms"] },
  { key: "hotel_tv",       label: "Hotel TV",                  group: "comms",       apiEnforced: false, requires: ["pms"] },
  { key: "spa",            label: "SPA & Wellness",            group: "hospitality", apiEnforced: true, enhances: ["pms"] },
  { key: "events",         label: "Заходи та банкети",         group: "hospitality", apiEnforced: true, enhances: ["pms"] },
  { key: "fb",             label: "Ресторан & F&B",            group: "hospitality", apiEnforced: true, enhances: ["pms"] },
  { key: "fb_pos",         label: "F&B Каса (POS)",            group: "hospitality", apiEnforced: false, parent: "fb" },
  { key: "fb_warehouse",   label: "F&B Склад",                 group: "hospitality", apiEnforced: true,  parent: "fb" },
  { key: "fb_analytics",   label: "F&B Аналітика / костинг",   group: "hospitality", apiEnforced: false, parent: "fb" },
  // External till. Works on its own (sync, revenue, charge to room); with F&B
  // the order bridge also sends QR / waiter orders to it. Included in every
  // plan: it was never gated before, and the paid parts are fb_qr / fb_waiter.
  { key: "poster",         label: "Інтеграція Poster POS",     group: "hospitality", apiEnforced: true,  enhances: ["fb", "pms"] },
  // Front-of-house channels. Both create fb_orders, which are then paid and
  // fiscalised either in Maison POS (fb_pos) or in Poster, so they need F&B
  // plus at least one of the two tills, and are sold separately from them.
  { key: "fb_qr",          label: "QR-замовлення гостей",      group: "hospitality", apiEnforced: true,  parent: "fb", requiresAny: [["fb_pos", "poster"]] },
  { key: "fb_waiter",      label: "Мобільний офіціант",        group: "hospitality", apiEnforced: false, parent: "fb", requiresAny: [["fb_pos", "poster"]] },
  { key: "automation",     label: "Автоматизація",             group: "advanced",    apiEnforced: true, enhances: ["pms"] },
  { key: "upsell",         label: "Upsell Engine",             group: "advanced",    apiEnforced: true, enhances: ["pms"] },
  { key: "ai_hub",         label: "AI Hub",                    group: "advanced",    apiEnforced: false },
  { key: "hq",             label: "HQ Multi-property",         group: "advanced",    apiEnforced: true, enhances: ["pms", "fb"] },
];

/** Hard dependencies per module (parent + requires). */
export const MODULE_REQUIRES: Record<string, string[]> = Object.fromEntries(
  MODULE_CATALOG.map(m => [m.key, [...(m.parent ? [m.parent] : []), ...(m.requires ?? [])]]),
);

export const MODULE_REQUIRES_ANY: Record<string, string[][]> = Object.fromEntries(
  MODULE_CATALOG.filter(m => m.requiresAny?.length).map(m => [m.key, m.requiresAny!]),
);

export const ALL_MODULE_KEYS = MODULE_CATALOG.map(m => m.key);

/** Dependencies of `key` that `set` does not satisfy; a "one of" group is shown as "a або b". */
function missingDeps(key: string, set: Set<string>): string[] {
  const hard = (MODULE_REQUIRES[key] ?? []).filter(dep => !set.has(dep));
  const any = (MODULE_REQUIRES_ANY[key] ?? []).filter(group => !group.some(dep => set.has(dep)))
    .map(group => group.join(" або "));
  return [...hard, ...any];
}

const STARTER = ["pms", "maintenance", "night_audit", "poster"];
const FB_SUITE = ["fb", "fb_pos", "fb_warehouse", "fb_qr", "fb_waiter"];

/**
 * Base modules per plan. Derived from the pricing catalog
 * (maison-hd/src/lib/modules.ts). Edit here to change packaging; the UI
 * follows automatically.
 */
export const PLAN_MODULES: Record<PlanKey, string[]> = {
  basic: STARTER,
  pro: [
    ...STARTER, "analytics", "revenue", "accounting", "booking_engine", "rentals",
    "inbox", "guest_portal", "hotel_tv", "spa", "events", ...FB_SUITE, "automation", "upsell",
  ],
  enterprise: ALL_MODULE_KEYS,
  // Restaurant / café only, no hotel PMS.
  pos: [...FB_SUITE, "fb_analytics", "poster"],
};

export const PLAN_LABELS: Record<PlanKey, string> = {
  basic: "Starter",
  pro: "Professional",
  enterprise: "Enterprise",
  pos: "POS (тільки ресторан)",
};

/** Accepts the names used across the codebase (organizations.plan, subscriptions.tier, pricing page). */
export function normalizePlan(plan: unknown): PlanKey {
  const p = String(plan ?? "").toLowerCase();
  if (p === "pro" || p === "professional") return "pro";
  if (p === "enterprise") return "enterprise";
  if (p === "pos") return "pos";
  return "basic"; // basic, starter, trial, unknown
}

export function isKnownModule(key: unknown): key is string {
  return typeof key === "string" && ALL_MODULE_KEYS.includes(key);
}

/** Removes modules whose hard dependencies are not all present (transitively). */
function dropOrphans(keys: Iterable<string>): string[] {
  const set = new Set(keys);
  let changed = true;
  while (changed) {
    changed = false;
    for (const key of [...set]) {
      if (missingDeps(key, set).length) { set.delete(key); changed = true; }
    }
  }
  return ALL_MODULE_KEYS.filter(k => set.has(k)); // stable catalog order
}

/** Requested modules that would be dropped because a hard dependency is missing. */
export function unmetDependencies(requested: string[]): { module: string; missing: string[] }[] {
  const effective = new Set(dropOrphans(requested));
  return requested.filter(k => isKnownModule(k) && !effective.has(k)).map(k => ({
    module: k,
    missing: missingDeps(k, effective),
  }));
}

/**
 * Keys that the old system actually honoured (sidebar moduleKey). Every other
 * catalog module (pms, ota, revenue, …) had no gate at all before, so legacy
 * tenants always keep it — whatever enabled_modules says.
 */
const LEGACY_GATED = new Set([
  "accounting", "ai_hub", "analytics", "automation", "events", "fb", "fb_analytics",
  "fb_pos", "fb_warehouse", "night_audit", "spa", "upsell",
]);

/** Legacy semantics of organizations.enabled_modules. */
export function legacyAllowedModules(enabledModules: unknown): string[] {
  const ungated = ALL_MODULE_KEYS.filter(k => !LEGACY_GATED.has(k));
  if (enabledModules === null || enabledModules === undefined) return dropOrphans(ALL_MODULE_KEYS);
  if (Array.isArray(enabledModules)) return dropOrphans([...ungated, ...enabledModules.filter(isKnownModule)]);
  if (typeof enabledModules === "object") {
    const map = enabledModules as Record<string, unknown>;
    return dropOrphans([...ungated, ...ALL_MODULE_KEYS.filter(k => LEGACY_GATED.has(k) && map[k] !== false)]);
  }
  return dropOrphans(ALL_MODULE_KEYS);
}

export interface OrgModuleRow {
  plan?: unknown;
  enabled_modules?: unknown;
  module_addons?: unknown;
  modules_disabled?: unknown;
  modules_configured?: unknown;
}

const asKeys = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isKnownModule) : []);

export function effectiveModules(row: OrgModuleRow): string[] {
  if (row.modules_configured !== true) return legacyAllowedModules(row.enabled_modules);
  const disabled = new Set(asKeys(row.modules_disabled));
  const base = [...PLAN_MODULES[normalizePlan(row.plan)], ...asKeys(row.module_addons)];
  return dropOrphans(base.filter(k => !disabled.has(k)));
}

/** addons/disabled such that the given plan yields exactly `target`. */
export function configForTarget(plan: unknown, target: string[]): { addons: string[]; disabled: string[] } {
  const planSet = new Set(PLAN_MODULES[normalizePlan(plan)]);
  const want = new Set(target.filter(isKnownModule));
  return {
    addons: ALL_MODULE_KEYS.filter(k => want.has(k) && !planSet.has(k)),
    disabled: ALL_MODULE_KEYS.filter(k => planSet.has(k) && !want.has(k)),
  };
}

// ── Lookup with a short cache ────────────────────────────────────────────────
const CACHE_TTL_MS = 30_000;
const cache = new Map<number, { at: number; modules: string[]; plan: PlanKey }>();

export function invalidateEntitlements(orgId?: number) {
  if (orgId === undefined) cache.clear();
  else cache.delete(orgId);
}

async function loadOrgRow(orgId: number): Promise<OrgModuleRow | null> {
  try {
    const r: any = await db.execute(sql`
      SELECT plan::text AS plan, enabled_modules, module_addons, modules_disabled, modules_configured
      FROM organizations WHERE id = ${orgId}`);
    return r?.rows?.[0] ?? null;
  } catch {
    // New columns not created yet (schema step failed): fall back to legacy rules.
    const r: any = await db.execute(sql`SELECT plan::text AS plan, enabled_modules FROM organizations WHERE id = ${orgId}`);
    return r?.rows?.[0] ?? null;
  }
}

export async function getOrgEntitlements(orgId: number): Promise<{ plan: PlanKey; modules: string[] }> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { plan: hit.plan, modules: hit.modules };
  const row = await loadOrgRow(orgId);
  const value = { plan: normalizePlan(row?.plan), modules: row ? effectiveModules(row) : [] };
  cache.set(orgId, { at: Date.now(), ...value });
  return value;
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
      const { modules } = await getOrgEntitlements(orgId);
      const missing = moduleKeys.find(key => !modules.includes(key));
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

/**
 * One-time conversion of legacy tenants to the new columns, preserving their
 * effective modules exactly. Idempotent and safe to run on every startup
 * (only rows with modules_configured = false are touched).
 */
export async function backfillModuleConfig(log: { info: (o: any, m: string) => void; warn: (o: any, m: string) => void }) {
  try {
    const r: any = await db.execute(sql`
      SELECT id, plan::text AS plan, enabled_modules FROM organizations WHERE modules_configured = false`);
    let converted = 0;
    for (const row of r?.rows ?? []) {
      const { addons, disabled } = configForTarget(row.plan, legacyAllowedModules(row.enabled_modules));
      await db.execute(sql`
        UPDATE organizations
           SET module_addons = ${`{${addons.join(",")}}`}::text[],
               modules_disabled = ${`{${disabled.join(",")}}`}::text[],
               modules_configured = true
         WHERE id = ${row.id} AND modules_configured = false`);
      converted++;
    }
    if (converted > 0) log.info({ converted }, "module entitlements: legacy tenants converted");
    invalidateEntitlements();
  } catch (err: any) {
    log.warn({ msg: err?.message }, "module entitlements backfill skipped");
  }
}
