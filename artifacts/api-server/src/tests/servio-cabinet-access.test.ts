import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  search: vi.fn(), sendSms: vi.fn(), getSms: vi.fn(), create: vi.fn(), consume: vi.fn(), sync: vi.fn(), checkout: vi.fn(),
}));
vi.mock("@workspace/db", () => ({
  organizationsTable: { id: "id", name: "name", slug: "slug" },
  pool: { query: vi.fn(async () => ({ rows: [] })) },
  db: { select: () => ({ from: () => ({ where: async () => [{ id: 1, name: "DOGODA", slug: "dogoda" }] }) }) },
}));
vi.mock("../lib/notify.js", () => ({ sendSms: f.sendSms, getSmsConfig: f.getSms }));
vi.mock("../lib/servio-cabinet-otp.js", () => ({
  cabinetSecret: () => "test-secret", createOtpChallenge: f.create, consumeOtpChallenge: f.consume,
}));
vi.mock("../lib/servio-external.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/servio-external.js")>()),
  searchServioBookingsByPhone: f.search,
  syncGuestRegistrationToServio: f.sync,
  syncOnlineCheckOutToServio: f.checkout,
}));

import router from "../routes/servio-cabinet.js";
import { phonesMatch } from "../lib/servio-external.js";

const app = express().use(express.json()).use(router);
const booking = { guestId: 7, guestName: "Тестовий Гість", client: { documentNumber: "SECRET123" } };

beforeEach(() => {
  vi.clearAllMocks();
  f.getSms.mockResolvedValue({ enabled: true, apiKey: "k", apiUrl: "u" });
  f.create.mockResolvedValue({ challengeId: "c1", code: "123456" });
  f.sendSms.mockResolvedValue({ ok: true });
  f.search.mockResolvedValue([booking]);
});

describe("guest cabinet access", () => {
  it("returns no booking data for a phone number alone and texts that number", async () => {
    const res = await request(app).post("/dogoda/lookup").send({ phone: "097 000 00 00" });
    expect(res.body).toEqual({ challengeId: "c1" });
    expect(f.sendSms).toHaveBeenCalledWith(1, "380970000000", expect.stringContaining("123456"));
  });

  it("answers the same way without a booking and sends nothing", async () => {
    f.search.mockResolvedValue([]);
    const res = await request(app).post("/dogoda/lookup").send({ phone: "0970000000" });
    expect(res.body).toEqual({ challengeId: "c1" });
    expect(f.sendSms).not.toHaveBeenCalled();
  });

  it("stays closed when SMS is not configured", async () => {
    f.getSms.mockResolvedValue(null);
    const res = await request(app).post("/dogoda/lookup").send({ phone: "0970000000" });
    expect(res.status).toBe(503);
    expect(f.search).not.toHaveBeenCalled();
  });

  it("does not serve another organization's address", async () => {
    const res = await request(app).post("/other-hotel/lookup").send({ phone: "0970000000" });
    expect(res.status).toBe(404);
    expect(f.search).not.toHaveBeenCalled();
  });

  it("returns bookings only after a correct code", async () => {
    f.consume.mockResolvedValue(null);
    const bad = await request(app).post("/dogoda/verify").send({ challengeId: "c1", code: "000000" });
    expect(bad.status).toBe(401);
    expect(f.search).not.toHaveBeenCalled();

    f.consume.mockResolvedValue("380970000000");
    const ok = await request(app).post("/dogoda/verify").send({ challengeId: "c1", code: "123456" });
    expect(ok.body.bookings).toHaveLength(1);
    expect(ok.body.sessionToken).toEqual(expect.any(String));
  });

  it("rejects changes without a verified session", async () => {
    for (const path of ["/dogoda/registration", "/dogoda/check-out"]) {
      const res = await request(app).post(path).send({ sessionToken: "forged.token", guestId: 7 });
      expect(res.status).toBe(401);
    }
    expect(f.sync).not.toHaveBeenCalled();
    expect(f.checkout).not.toHaveBeenCalled();
  });

  it("does not match numbers that only share the last nine digits", () => {
    expect(phonesMatch("+380 97 000 00 00", "0970000000")).toBe(true);
    expect(phonesMatch("+48 970 000 000", "0970000000")).toBe(false);
    expect(phonesMatch("+1 097 000 0000", "0970000000")).toBe(false);
  });
});
