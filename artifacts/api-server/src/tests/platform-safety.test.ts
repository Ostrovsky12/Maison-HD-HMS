import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../lib/auth.js", () => ({ requireAuth: (req: any, _res: any, next: any) => { req.user = { organizationId: 1 }; next(); } }));
vi.mock("../lib/objectStorage.js", () => ({ objectStorageClient: {} }));
vi.mock("../lib/audit.js", () => ({ logAudit: vi.fn() }));

import ota from "../routes/ota.js";
import { isBackupDue } from "../lib/backup.js";

describe("channel manager without a provider", () => {
  const app = express().use(ota);
  it("shows no sample channels and refuses to simulate a sync", async () => {
    expect((await request(app).get("/channels")).body.channels).toEqual([]);
    expect((await request(app).post("/channels/1/sync")).status).toBe(501);
  });
});

describe("backup catch-up", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  it("runs when there is no backup or the newest is a day old", () => {
    expect(isBackupDue([], now)).toBe(true);
    expect(isBackupDue(["backups/backup-2026-12-09T09-57-40.sql.gz"], now)).toBe(true);
  });
  it("does not repeat within a day", () => {
    expect(isBackupDue(["backups/backup-2026-12-30T02-00-00.sql.gz"], now)).toBe(false);
  });
});
