/**
 * API-level module enforcement (requireModule). Previously modules were only
 * hidden in the sidebar; the API served every module to every tenant.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { db } from "@workspace/db";
import { signToken } from "../lib/auth.js";
import { isModuleEnabled, requireModule, invalidateEntitlements } from "../lib/entitlements.js";

function token(organizationId: number | null, role = "owner") {
  return `Bearer ${signToken({ userId: 1, email: "t@t.t", role, organizationId, propertyId: null })}`;
}

const app = express();
app.use("/api/fb", requireModule("fb"), (_req, res) => { res.json({ ok: true }); });
app.use("/api/fb-wh", requireModule("fb_warehouse"), (_req, res) => { res.json({ ok: true }); });

function orgModules(value: unknown) {
  vi.mocked(db.execute).mockResolvedValue({ rows: [{ enabled_modules: value }] } as any);
}

beforeEach(() => {
  vi.mocked(db.execute).mockReset();
  invalidateEntitlements();
});

describe("isModuleEnabled", () => {
  it("null means no restriction (existing tenants keep all modules)", () => {
    expect(isModuleEnabled(null, "fb")).toBe(true);
  });
  it("array is a whitelist", () => {
    expect(isModuleEnabled(["spa"], "spa")).toBe(true);
    expect(isModuleEnabled(["spa"], "fb")).toBe(false);
  });
  it("object form: only explicit false disables; integration config is ignored", () => {
    const settings = { fb: false, spa: true, posterConfig: { apiKey: "x" } };
    expect(isModuleEnabled(settings, "fb")).toBe(false);
    expect(isModuleEnabled(settings, "spa")).toBe(true);
    expect(isModuleEnabled({ posterConfig: {} }, "fb")).toBe(true);
  });
  it("sub-modules follow their parent", () => {
    expect(isModuleEnabled({ fb: false }, "fb_warehouse")).toBe(false);
    expect(isModuleEnabled(["fb_warehouse"], "fb_warehouse")).toBe(false);
    expect(isModuleEnabled(["fb", "fb_warehouse"], "fb_warehouse")).toBe(true);
  });
});

describe("requireModule middleware", () => {
  it("blocks a tenant whose plan does not include the module", async () => {
    orgModules({ fb: false });
    const res = await request(app).get("/api/fb/orders").set("Authorization", token(5));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "ModuleNotEnabled", module: "fb" });
  });

  it("allows a tenant with the module", async () => {
    orgModules(["fb"]);
    const res = await request(app).get("/api/fb/orders").set("Authorization", token(5));
    expect(res.status).toBe(200);
  });

  it("blocks a sub-module when it is not in the whitelist", async () => {
    orgModules(["fb"]);
    const res = await request(app).get("/api/fb-wh/items").set("Authorization", token(5));
    expect(res.status).toBe(403);
  });

  it("never restricts super_admin and never touches public (token-less) requests", async () => {
    orgModules({ fb: false });
    expect((await request(app).get("/api/fb/x").set("Authorization", token(5, "super_admin"))).status).toBe(200);
    expect((await request(app).get("/api/fb/public/menu")).status).toBe(200);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("caches the organization lookup", async () => {
    orgModules(["fb"]);
    await request(app).get("/api/fb/a").set("Authorization", token(5));
    await request(app).get("/api/fb/b").set("Authorization", token(5));
    expect(db.execute).toHaveBeenCalledTimes(1);
  });
});
