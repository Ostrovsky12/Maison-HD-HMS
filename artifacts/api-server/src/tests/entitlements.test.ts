/**
 * Module entitlements: plan + add-ons − disabled, enforced by the API
 * (requireModule). Legacy tenants keep exactly their previous access.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { db } from "@workspace/db";
import { signToken } from "../lib/auth.js";
import {
  effectiveModules, legacyAllowedModules, configForTarget, normalizePlan,
  requireModule, invalidateEntitlements, backfillModuleConfig, PLAN_MODULES, ALL_MODULE_KEYS,
  unmetDependencies, MODULE_REQUIRES,
} from "../lib/entitlements.js";

function token(organizationId: number | null, role = "owner") {
  return `Bearer ${signToken({ userId: 1, email: "t@t.t", role, organizationId, propertyId: null })}`;
}

const app = express();
app.use("/api/fb", requireModule("fb"), (_req, res) => { res.json({ ok: true }); });
app.use("/api/fb-wh", requireModule("fb_warehouse"), (_req, res) => { res.json({ ok: true }); });
app.use("/api/bookings", requireModule("pms"), (_req, res) => { res.json({ ok: true }); });

function orgRow(row: Record<string, unknown>) {
  vi.mocked(db.execute).mockResolvedValue({ rows: [row] } as any);
}

beforeEach(() => {
  vi.mocked(db.execute).mockReset();
  invalidateEntitlements();
});

describe("plans", () => {
  it("normalizes the plan names used across the codebase", () => {
    expect(normalizePlan("professional")).toBe("pro");
    expect(normalizePlan("starter")).toBe("basic");
    expect(normalizePlan("trial")).toBe("basic");
    expect(normalizePlan("pos")).toBe("pos");
    expect(normalizePlan("enterprise")).toBe("enterprise");
  });

  it("POS plan has the restaurant suite and no hotel PMS", () => {
    const mods = effectiveModules({ plan: "pos", modules_configured: true });
    expect(mods).toEqual(expect.arrayContaining(["fb", "fb_pos", "fb_warehouse"]));
    expect(mods).not.toContain("pms");
  });

  it("Starter is PMS without F&B; Enterprise has everything", () => {
    const basic = effectiveModules({ plan: "basic", modules_configured: true });
    expect(basic).toContain("pms");
    expect(basic).not.toContain("fb");
    expect(effectiveModules({ plan: "enterprise", modules_configured: true })).toEqual(ALL_MODULE_KEYS);
  });
});

describe("effectiveModules", () => {
  it("plan + add-ons − disabled", () => {
    const mods = effectiveModules({
      plan: "basic", modules_configured: true, module_addons: ["fb", "fb_pos"], modules_disabled: ["night_audit"],
    });
    expect(mods).toEqual(expect.arrayContaining(["pms", "maintenance", "fb", "fb_pos"]));
    expect(mods).not.toContain("night_audit");
  });

  it("sub-modules are dropped when the parent is off", () => {
    expect(effectiveModules({ plan: "basic", modules_configured: true, module_addons: ["fb_warehouse"] })).not.toContain("fb_warehouse");
    expect(effectiveModules({ plan: "pro", modules_configured: true, modules_disabled: ["fb"] })).not.toContain("fb_pos");
  });

  it("ignores unknown keys", () => {
    expect(effectiveModules({ plan: "basic", modules_configured: true, module_addons: ["hack"] })).not.toContain("hack");
  });

  it("unconfigured tenants keep the legacy enabled_modules behaviour", () => {
    expect(effectiveModules({ plan: "basic", enabled_modules: null })).toEqual(ALL_MODULE_KEYS);
    expect(effectiveModules({ plan: "basic", enabled_modules: { fb: false, posterConfig: {} } })).not.toContain("fb");
    // Array whitelist only ever applied to the old sidebar keys; PMS etc. were never gated.
    const arr = effectiveModules({ plan: "basic", enabled_modules: ["spa"] });
    expect(arr).toEqual(expect.arrayContaining(["spa", "pms", "ota"]));
    expect(arr).not.toContain("night_audit"); // night_audit was a sidebar key, so the whitelist applied
    expect(arr).not.toContain("fb");
    expect(arr).not.toContain("events");
  });
});

describe("module dependencies", () => {
  it("every plan package is dependency-closed", () => {
    for (const [plan, mods] of Object.entries(PLAN_MODULES)) {
      expect(unmetDependencies(mods), plan).toEqual([]);
    }
  });

  it("modules that need PMS are dropped without it", () => {
    const mods = effectiveModules({
      plan: "pos", modules_configured: true, module_addons: ["night_audit", "ota", "revenue", "spa", "minibar"],
    });
    expect(mods).not.toContain("night_audit");
    expect(mods).not.toContain("ota");
    expect(mods).not.toContain("revenue");
    expect(mods).toContain("spa"); // soft dependency only: works without rooms
    expect(unmetDependencies(["fb", "night_audit"])).toEqual([{ module: "night_audit", missing: ["pms"] }]);
  });

  it("disabling PMS on a Professional tenant removes everything built on it", () => {
    const mods = effectiveModules({ plan: "pro", modules_configured: true, modules_disabled: ["pms"] });
    for (const k of ["night_audit", "revenue", "booking_engine", "rentals", "guest_portal", "hotel_tv"]) expect(mods).not.toContain(k);
    for (const k of ["fb", "fb_pos", "spa", "events", "accounting"]) expect(mods).toContain(k);
  });

  it("catalog dependencies point to known modules and have no cycles", () => {
    for (const [key, deps] of Object.entries(MODULE_REQUIRES)) {
      for (const d of deps) { expect(ALL_MODULE_KEYS).toContain(d); expect(d).not.toBe(key); }
    }
    // closure terminates and the full set is self-consistent
    expect(unmetDependencies(ALL_MODULE_KEYS)).toEqual([]);
  });
});

describe("migration of legacy tenants", () => {
  it("configForTarget reproduces the legacy set exactly for any plan", () => {
    const legacySets = [null, { fb: false, spa: false }, ["pms", "fb", "fb_pos"], { posterConfig: { apiKey: "x" } }];
    for (const legacy of legacySets) {
      const target = legacyAllowedModules(legacy);
      for (const plan of Object.keys(PLAN_MODULES)) {
        const { addons, disabled } = configForTarget(plan, target);
        expect(effectiveModules({ plan, modules_configured: true, module_addons: addons, modules_disabled: disabled })).toEqual(target);
      }
    }
  });

  it("backfill converts only unconfigured tenants and marks them configured", async () => {
    vi.mocked(db.execute)
      .mockResolvedValueOnce({ rows: [{ id: 7, plan: "basic", enabled_modules: { fb: false } }] } as any)
      .mockResolvedValue({ rows: [] } as any);
    await backfillModuleConfig({ info: vi.fn(), warn: vi.fn() });
    expect(db.execute).toHaveBeenCalledTimes(2);
  });
});

describe("requireModule middleware", () => {
  it("blocks PMS for a POS-only tenant and allows F&B", async () => {
    orgRow({ plan: "pos", modules_configured: true, module_addons: [], modules_disabled: [] });
    expect((await request(app).get("/api/bookings").set("Authorization", token(5))).status).toBe(403);
    expect((await request(app).get("/api/fb/orders").set("Authorization", token(5))).status).toBe(200);
  });

  it("blocks F&B for a Starter tenant unless bought as an add-on", async () => {
    orgRow({ plan: "basic", modules_configured: true, module_addons: [], modules_disabled: [] });
    const res = await request(app).get("/api/fb/orders").set("Authorization", token(5));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "ModuleNotEnabled", module: "fb" });

    invalidateEntitlements();
    orgRow({ plan: "basic", modules_configured: true, module_addons: ["fb"], modules_disabled: [] });
    expect((await request(app).get("/api/fb/orders").set("Authorization", token(5))).status).toBe(200);
    expect((await request(app).get("/api/fb-wh/items").set("Authorization", token(5))).status).toBe(403);
  });

  it("never restricts super_admin and never touches public (token-less) requests", async () => {
    orgRow({ plan: "basic", modules_configured: true });
    expect((await request(app).get("/api/fb/x").set("Authorization", token(5, "super_admin"))).status).toBe(200);
    expect((await request(app).get("/api/fb/public/menu")).status).toBe(200);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("caches the organization lookup", async () => {
    orgRow({ plan: "enterprise", modules_configured: true });
    await request(app).get("/api/fb/a").set("Authorization", token(5));
    await request(app).get("/api/fb/b").set("Authorization", token(5));
    expect(db.execute).toHaveBeenCalledTimes(1);
  });
});

describe("QR ordering and mobile waiter work with Maison POS or Poster", () => {
  const conf = (plan: string, addons: string[], disabled: string[] = []) =>
    effectiveModules({ plan, modules_configured: true, module_addons: addons, modules_disabled: disabled });

  it("runs with Poster as the till, without Maison POS", () => {
    const mods = conf("basic", ["fb", "fb_qr", "fb_waiter"]);
    expect(mods).toEqual(expect.arrayContaining(["poster", "fb_qr", "fb_waiter"]));
    expect(mods).not.toContain("fb_pos");
  });

  it("runs with Maison POS, without Poster", () => {
    const mods = conf("pos", [], ["poster"]);
    expect(mods).toEqual(expect.arrayContaining(["fb_pos", "fb_qr", "fb_waiter"]));
    expect(mods).not.toContain("poster");
  });

  it("is switched off when there is no till at all, or no F&B", () => {
    expect(conf("pos", [], ["poster", "fb_pos"])).not.toContain("fb_qr");
    expect(conf("basic", ["fb_qr", "fb_waiter"])).not.toContain("fb_qr");
  });

  it("explains the missing till as one choice", () => {
    expect(unmetDependencies(["fb", "fb_qr"])).toEqual([{ module: "fb_qr", missing: ["fb_pos або poster"] }]);
  });

  it("keeps Poster independent of F&B (charge to room, sync)", () => {
    expect(conf("basic", [])).toContain("poster");
    expect(effectiveModules({ enabled_modules: { fb: false } })).toContain("poster");
  });

  it("keeps QR and waiter for legacy tenants that had F&B without Maison POS", () => {
    const mods = effectiveModules({ enabled_modules: ["pms", "fb"] });
    expect(mods).toEqual(expect.arrayContaining(["fb_qr", "fb_waiter"]));
  });
});
