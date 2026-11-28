/**
 * Stage 0 security fixes (production-readiness roadmap):
 *  • tenant scoping helpers: an empty id list matches nothing
 *  • night audit / audit logs scoped to the caller's organization
 *  • analytics dashboard no longer drops the filter for tenants without units
 *  • KPI snapshots / forecasts are per organization
 *  • housekeeping rejects org-less non-admin tokens
 *  • OTA demo channels are not written into real tenants
 *  • POST /auth/admin-upsert-user is gone
 *  • LiqPay / Fondy webhooks: no fallback keys, signatures verified, replay-safe
 *  • simulate-payment: sandbox only, own organization only
 *  • storage upload URLs and guide writes require authentication
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import crypto from "crypto";

vi.mock("../lib/objectStorage", () => ({
  ObjectStorageService: class {
    getObjectEntityUploadURL = vi.fn().mockResolvedValue("https://upload.example/x");
    normalizeObjectEntityPath = vi.fn().mockReturnValue("/objects/x");
  },
  ObjectNotFoundError: class extends Error {},
}));

import { db } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { signToken } from "../lib/auth.js";
import { invalidateEntitlements } from "../lib/entitlements.js";
import { scopeIn, resolveTenantScope, scopeCondition } from "../lib/tenant-scope.js";
import { fondySignature, liqpaySignature, verifyFondySignature, verifyLiqpaySignature } from "../lib/payment-signatures.js";
import nightAuditRouter from "../routes/night-audit.js";
import analyticsRouter from "../routes/analytics.js";
import housekeepingRouter from "../routes/housekeeping.js";
import otaRouter from "../routes/ota.js";
import authRouter from "../routes/auth.js";
import webhooksRouter from "../routes/webhooks.js";
import storageRouter from "../routes/storage.js";
import guideRouter from "../routes/guide.js";
import organizationsRouter from "../routes/organizations.js";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.log = { error: vi.fn(), warn: vi.fn() }; next(); });
app.use("/api/audit", nightAuditRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/housekeeping", housekeepingRouter);
app.use("/api/ota", otaRouter);
app.use("/api/auth", authRouter);
app.use("/api/webhooks", webhooksRouter);
app.use("/api/guide", guideRouter);
app.use("/api/organizations", organizationsRouter);
app.use("/api", storageRouter);
app.use((err: any, _req: any, res: any, _next: any) => { console.error("TEST_APP_ERROR", err); res.status(500).json({ error: String(err?.message) }); });

function token(organizationId: number | null, role = "owner", userId = 7) {
  return `Bearer ${signToken({ userId, email: "t@t.t", role, organizationId, propertyId: null })}`;
}

/** Chainable query-builder stub that records every .where() condition. */
function chain(rows: any[], wheres: any[]) {
  const c: any = {
    from: vi.fn(() => c), leftJoin: vi.fn(() => c), innerJoin: vi.fn(() => c),
    orderBy: vi.fn(() => c), limit: vi.fn(() => c), groupBy: vi.fn(() => c),
    where: vi.fn((cond: any) => { wheres.push(cond); return c; }),
    then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
  };
  return c;
}

function mockSelects(...results: any[][]) {
  const wheres: any[] = [];
  let i = 0;
  vi.mocked(db.select).mockImplementation((() => chain(results[i++] ?? [], wheres)) as any);
  return wheres;
}

function mockInsert(returned: any[] = [{ id: 1 }]) {
  const values = vi.fn(() => ({ returning: vi.fn().mockResolvedValue(returned), then: (r: any) => Promise.resolve(undefined).then(r) }));
  vi.mocked(db.insert).mockImplementation((() => ({ values })) as any);
  return values;
}

function mockUpdate() {
  const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{}]), then: (r: any) => Promise.resolve(undefined).then(r) })) }));
  vi.mocked(db.update).mockImplementation((() => ({ set })) as any);
  return set;
}

const containsOp = (cond: any, pred: (c: any) => boolean): boolean => {
  if (!cond || typeof cond !== "object") return false;
  if (pred(cond)) return true;
  return Array.isArray(cond.args) && cond.args.some((a: any) => containsOp(a, pred));
};
const isSqlFalse = (c: any) => c.op === "sql" && c.text === "false";

const savedEnv = { ...process.env };
beforeEach(() => {
  vi.mocked(db.select).mockReset();
  vi.mocked(db.insert).mockReset();
  vi.mocked(db.update).mockReset();
  // Module lookups (requireModule inside analytics) see an Enterprise tenant.
  vi.mocked(db.execute).mockReset().mockResolvedValue({ rows: [{ plan: "enterprise", modules_configured: true }] } as any);
  invalidateEntitlements();
  vi.mocked((db as any).$client.query).mockReset().mockResolvedValue({ rows: [{ total: 0 }] });
  vi.mocked(eq).mockClear();
});
afterEach(() => { process.env = { ...savedEnv }; });

// ── Helpers ─────────────────────────────────────────────────────────────────
describe("tenant-scope helpers", () => {
  it("scopeIn with an empty list matches nothing instead of everything", () => {
    expect(scopeIn({}, [])).toMatchObject({ op: "sql", text: "false" });
    expect(scopeIn({}, [1, 2])).toMatchObject({ op: "inArray" });
  });

  it("resolves scope: org user, platform operator, org-less staff", () => {
    expect(resolveTenantScope({ organizationId: 5, role: "owner" })).toEqual({ kind: "org", orgId: 5 });
    expect(resolveTenantScope({ organizationId: null, role: "super_admin" })).toEqual({ kind: "all" });
    expect(resolveTenantScope({ organizationId: null, role: "manager" })).toEqual({ kind: "none" });
  });

  it("scopeCondition: null means unrestricted, [] means nothing", () => {
    expect(scopeCondition({}, null)).toBeUndefined();
    expect(scopeCondition({}, [])).toMatchObject({ text: "false" });
  });
});

// ── Night audit ─────────────────────────────────────────────────────────────
describe("night audit isolation", () => {
  it("GET /audit/night filters by the caller's organization", async () => {
    const wheres = mockSelects([{ id: 1 }]);
    const res = await request(app).get("/api/audit/night").set("Authorization", token(42));
    expect(res.status).toBe(200);
    expect(wheres[0]).toMatchObject({ op: "eq" });
    expect(wheres[0].args[1]).toBe(42);
  });

  it("GET /audit/night rejects org-less non-admin users", async () => {
    mockSelects([{ id: 1 }]);
    const res = await request(app).get("/api/audit/night").set("Authorization", token(null, "manager"));
    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("POST /audit/night stores the organization and the real user id", async () => {
    mockSelects([], []); // org has no properties
    const values = mockInsert([{ id: 9 }]);
    const res = await request(app).post("/api/audit/night").set("Authorization", token(42, "owner", 77)).send({ auditDate: "2026-01-01" });
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 42, performedById: 77, totalUnits: 0 }));
  });

  it("POST /audit/night without organization is refused", async () => {
    const res = await request(app).post("/api/audit/night").set("Authorization", token(null, "super_admin")).send({});
    expect(res.status).toBe(403);
  });

  it("GET /audit/logs reads only the caller's organization", async () => {
    const res = await request(app).get("/api/audit/logs").set("Authorization", token(42));
    expect(res.status).toBe(200);
    const params = vi.mocked((db as any).$client.query).mock.calls[0][1];
    expect(params[0]).toBe(42);
  });
});

// ── Analytics ───────────────────────────────────────────────────────────────
describe("analytics dashboard isolation", () => {
  it("tenant without properties sees no other tenant's bookings", async () => {
    // properties → [], then every following select returns []
    const wheres = mockSelects([], [], [], [], []);
    const res = await request(app).get("/api/analytics/dashboard").set("Authorization", token(42));
    expect(res.status).toBe(200);
    const bookingQueries = wheres.slice(1);
    expect(bookingQueries.length).toBeGreaterThan(0);
    for (const w of bookingQueries) {
      expect(w).toBeDefined();
      expect(containsOp(w, isSqlFalse)).toBe(true);
    }
  });

  it("KPI history requires an organization and filters by it", async () => {
    let res = await request(app).get("/api/analytics/kpi").set("Authorization", token(null, "super_admin"));
    expect(res.status).toBe(403);

    const wheres = mockSelects([]);
    res = await request(app).get("/api/analytics/kpi").set("Authorization", token(42));
    expect(res.status).toBe(200);
    expect(containsOp(wheres[0], c => c.op === "eq" && c.args[1] === 42)).toBe(true);
  });

  it("KPI generate writes a per-organization snapshot", async () => {
    mockSelects([], [], []); // properties, (no bookings query), existing kpi
    const values = mockInsert([{ id: 1 }]);
    const res = await request(app).post("/api/analytics/kpi/generate").set("Authorization", token(42));
    expect(res.status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 42 }));
  });
});

// ── Housekeeping / OTA ──────────────────────────────────────────────────────
describe("housekeeping and OTA", () => {
  it("housekeeping rejects org-less non-admin tokens on every route", async () => {
    for (const path of ["/api/housekeeping/dashboard", "/api/housekeeping/tasks", "/api/housekeeping/unit-statuses"]) {
      const res = await request(app).get(path).set("Authorization", token(null, "housekeeping"));
      expect(res.status).toBe(403);
    }
    expect(db.select).not.toHaveBeenCalled();
  });

  it("OTA does not seed demo channels into a real tenant", async () => {
    delete process.env.OTA_DEMO_SEED;
    mockSelects([], []);
    const res = await request(app).get("/api/ota/channels").set("Authorization", token(42));
    expect(res.status).toBe(200);
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ── Auth ────────────────────────────────────────────────────────────────────
describe("auth", () => {
  it("admin-upsert-user endpoint no longer exists", async () => {
    process.env.SUPER_ADMIN_PASSWORD = "";
    const res = await request(app).post("/api/auth/admin-upsert-user")
      .send({ email: "x@x.x", password: "p", role: "super_admin", adminPassword: "" });
    expect(res.status).toBe(404);
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ── Payment webhooks ────────────────────────────────────────────────────────
describe("payment signatures", () => {
  it("LiqPay signature round-trip and rejection", () => {
    const data = Buffer.from(JSON.stringify({ order_id: "SUB-1" })).toString("base64");
    const sig = liqpaySignature("priv", data);
    expect(verifyLiqpaySignature("priv", data, sig)).toBe(true);
    expect(verifyLiqpaySignature("other", data, sig)).toBe(false);
    expect(verifyLiqpaySignature("", data, sig)).toBe(false);
  });

  it("Fondy signature: sorted keys, empty values skipped, signature excluded", () => {
    const params = { order_status: "approved", order_id: "SUB-1", amount: "1000", merchant_id: "123", empty: "" };
    const expected = crypto.createHash("sha1").update("secret|1000|123|SUB-1|approved").digest("hex");
    expect(fondySignature("secret", params)).toBe(expected);
    expect(verifyFondySignature("secret", { ...params, signature: expected, response_signature_string: "x" })).toBe(true);
    expect(verifyFondySignature("secret", { ...params, order_status: "declined", signature: expected })).toBe(false);
    expect(verifyFondySignature("secret", params)).toBe(false);
  });
});

describe("subscription webhooks", () => {
  const pending = { id: 1, invoiceId: 5, organizationId: 42, status: "pending" };

  it("LiqPay webhook refuses to run without a configured key (no sandbox fallback)", async () => {
    delete process.env.LIQPAY_PRIVATE_KEY;
    const data = Buffer.from(JSON.stringify({ order_id: "SUB-1", status: "success" })).toString("base64");
    const res = await request(app).post("/api/webhooks/liqpay").send({ data, signature: liqpaySignature("sandbox_private_key", data) });
    expect(res.status).toBe(503);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("LiqPay webhook rejects a bad signature", async () => {
    process.env.LIQPAY_PRIVATE_KEY = "real";
    const data = Buffer.from(JSON.stringify({ order_id: "SUB-1", status: "success" })).toString("base64");
    const res = await request(app).post("/api/webhooks/liqpay").send({ data, signature: "forged" });
    expect(res.status).toBe(400);
  });

  it("Fondy webhook refuses without FONDY_SECRET_KEY and rejects forged callbacks", async () => {
    delete process.env.FONDY_SECRET_KEY;
    let res = await request(app).post("/api/webhooks/fondy").send({ order_id: "SUB-1", order_status: "approved" });
    expect(res.status).toBe(503);

    process.env.FONDY_SECRET_KEY = "secret";
    res = await request(app).post("/api/webhooks/fondy").send({ order_id: "SUB-1", order_status: "approved", signature: "forged" });
    expect(res.status).toBe(400);
    res = await request(app).post("/api/webhooks/fondy").send({ order_id: "SUB-1", order_status: "approved" });
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("Fondy webhook accepts a correctly signed callback", async () => {
    process.env.FONDY_SECRET_KEY = "secret";
    const params: Record<string, string> = { order_id: "SUB-1", order_status: "approved", amount: "1200" };
    params.signature = fondySignature("secret", params);
    mockSelects([pending], [{ id: 5, organizationId: 42, period: "monthly", tier: "pro" }], [{ id: 3 }]);
    const set = mockUpdate();
    const res = await request(app).post("/api/webhooks/fondy").send(params);
    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
  });

  it("a replayed callback for an already-paid payment does not re-activate", async () => {
    process.env.FONDY_SECRET_KEY = "secret";
    const params: Record<string, string> = { order_id: "SUB-1", order_status: "approved" };
    params.signature = fondySignature("secret", params);
    mockSelects([{ ...pending, status: "success" }]);
    mockUpdate();
    const res = await request(app).post("/api/webhooks/fondy").send(params);
    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("simulate-payment is disabled once a real LiqPay key is configured", async () => {
    process.env.LIQPAY_PRIVATE_KEY = "real";
    const res = await request(app).post("/api/webhooks/simulate-payment").set("Authorization", token(42)).send({ orderId: "SUB-1" });
    expect(res.status).toBe(403);
  });

  it("simulate-payment is disabled in production by default", async () => {
    delete process.env.LIQPAY_PRIVATE_KEY;
    process.env.NODE_ENV = "production";
    const res = await request(app).post("/api/webhooks/simulate-payment").set("Authorization", token(42)).send({ orderId: "SUB-1" });
    expect(res.status).toBe(403);
  });

  it("simulate-payment cannot settle another organization's payment", async () => {
    delete process.env.LIQPAY_PRIVATE_KEY;
    process.env.NODE_ENV = "test";
    mockSelects([{ ...pending, organizationId: 99 }]);
    mockUpdate();
    const res = await request(app).post("/api/webhooks/simulate-payment").set("Authorization", token(42)).send({ orderId: "SUB-1" });
    expect(res.status).toBe(404);
    expect(db.update).not.toHaveBeenCalled();
  });
});

// ── Storage / guide ─────────────────────────────────────────────────────────
describe("storage and guide", () => {
  it("upload URL requires authentication", async () => {
    const body = { name: "a.jpg", size: 10, contentType: "image/jpeg" };
    let res = await request(app).post("/api/storage/uploads/request-url").send(body);
    expect(res.status).toBe(401);
    res = await request(app).post("/api/storage/uploads/request-url").set("Authorization", token(42)).send(body);
    expect(res.status).toBe(200);
  });

  it("guide writes require a guide editor", async () => {
    delete process.env.GUIDE_ADMIN_ORG_ID;
    let res = await request(app).post("/api/guide/locations").send({ titleUa: "x" });
    expect(res.status).toBe(401);
    res = await request(app).post("/api/guide/locations").set("Authorization", token(42)).send({ titleUa: "x" });
    expect(res.status).toBe(403);
    res = await request(app).put("/api/guide/routes/1").set("Authorization", token(42)).send({});
    expect(res.status).toBe(403);
    res = await request(app).delete("/api/guide/locations/1").set("Authorization", token(42));
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("owner of the guide organization may edit", async () => {
    process.env.GUIDE_ADMIN_ORG_ID = "42";
    const res = await request(app).delete("/api/guide/routes/1").set("Authorization", token(42, "owner"));
    expect(res.status).toBe(204);
  });

  it("force-seed is super_admin only (no shared password)", async () => {
    process.env.SUPER_ADMIN_PASSWORD = "pw";
    let res = await request(app).post("/api/guide/admin/force-seed").set("x-admin-password", "pw");
    expect(res.status).toBe(401);
    res = await request(app).post("/api/guide/admin/force-seed").set("Authorization", token(42, "owner"));
    expect(res.status).toBe(403);
  });
});

// ── Billing fields ──────────────────────────────────────────────────────────
describe("organization self-service", () => {
  it("a tenant cannot upgrade its own plan or reactivate itself", async () => {
    for (const body of [{ plan: "enterprise" }, { subscriptionStatus: "active" }, { isActive: true }]) {
      const res = await request(app).patch("/api/organizations/42").set("Authorization", token(42)).send(body);
      expect(res.status).toBe(403);
    }
    expect(db.update).not.toHaveBeenCalled();
  });

  it("an unknown plan is rejected even for super_admin", async () => {
    const res = await request(app).patch("/api/organizations/42").set("Authorization", token(null, "super_admin")).send({ plan: "gold" });
    expect(res.status).toBe(400);
  });

  it("GET /organizations/me returns the effective module list", async () => {
    mockSelects([{ id: 42, name: "A", plan: "pos" }]);
    vi.mocked(db.execute).mockResolvedValue({ rows: [{ plan: "pos", modules_configured: true }] } as any);
    const res = await request(app).get("/api/organizations/me").set("Authorization", token(42));
    expect(res.status).toBe(200);
    expect(res.body.modules).toContain("fb");
    expect(res.body.modules).not.toContain("pms");
  });
});
