import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { denyFieldStaff } from "../lib/field-staff.js";
import { signToken } from "../lib/auth.js";

const app = express();
app.use("/guests", denyFieldStaff, (_req, res) => { res.json({ ok: true }); });
const tok = (role: string) => `Bearer ${signToken({ userId: 1, email: "x@example.test", role, organizationId: 1, propertyId: null })}`;

describe("denyFieldStaff", () => {
  it("blocks housekeeping and technician roles from guest/finance APIs", async () => {
    expect((await request(app).get("/guests").set("Authorization", tok("housekeeping"))).status).toBe(403);
    expect((await request(app).get("/guests").set("Authorization", tok("technician"))).status).toBe(403);
  });
  it("lets other roles and public callers through", async () => {
    expect((await request(app).get("/guests").set("Authorization", tok("reception"))).status).toBe(200);
    expect((await request(app).get("/guests")).status).toBe(200);
  });
});
