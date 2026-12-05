import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ verify: vi.fn(), pair: vi.fn(), poll: vi.fn(), ack: vi.fn(), warn: vi.fn() }));
const kitchen = vi.hoisted(() => ({ poll: vi.fn(), claim: vi.fn(), result: vi.fn() }));
vi.mock("../lib/poster-kitchen.js", () => ({
  pollKitchen: kitchen.poll, claimKitchen: kitchen.claim, recordKitchen: kitchen.result,
}));
vi.mock("../lib/poster-pos-notifications.js", () => ({
  verifyPosSignature: mocks.verify, authenticatePos: mocks.pair, pollPos: mocks.poll, acknowledgePos: mocks.ack,
  PosterPosError: class extends Error {
    constructor(public status: number, message: string, public signatureFailure?: string) { super(message); }
  },
}));
import router from "../routes/poster-pos.js";
import { PosterPosError } from "../lib/poster-pos-notifications.js";
const app = express(); app.use(express.json());
app.use((req: any, _res, next) => { req.log = { warn: mocks.warn }; next(); });
app.use("/api/poster-pos", router);
const session = { account: "hotel", spotId: 1, tabletId: 2, token: `1.${"a".repeat(64)}` };
beforeEach(() => {
  vi.clearAllMocks(); mocks.verify.mockImplementation(() => {});
  mocks.poll.mockResolvedValue({ notifications: [] }); mocks.ack.mockResolvedValue({ ok: true });
  kitchen.poll.mockResolvedValue({ enabled: false, jobs: [] });
  kitchen.claim.mockResolvedValue({ attemptId: "b".repeat(64) }); kitchen.result.mockResolvedValue({ ok: true });
});
describe("signed Poster terminal endpoints", () => {
  it("returns the exact pairing failure for the existing terminal UI", async () => {
    const error = "Код створено для каси Poster ID 1, а поточна каса має ID 2.";
    mocks.pair.mockRejectedValueOnce(new PosterPosError(403, error));
    const response = await request(app).post("/api/poster-pos/pair")
      .send({ account: session.account, spotId: session.spotId, tabletId: session.tabletId, code: session.token });
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error });
    expect(response.headers["cache-control"]).toBe("no-store");
  });
  it("rejects unsigned requests before accessing the inbox", async () => {
    mocks.verify.mockImplementation(() => { throw new PosterPosError(403, "Invalid signature"); });
    expect((await request(app).post("/api/poster-pos/poll").send(session)).status).toBe(403);
    expect(mocks.poll).not.toHaveBeenCalled();
  });
  it("logs only a safe signature failure category, never request credentials", async () => {
    mocks.verify.mockImplementation(() => { throw new PosterPosError(403, "Запит прострочено.", "expired_request"); });
    const response = await request(app).post("/api/poster-pos/pair").send({ ...session, code: session.token });
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Запит прострочено." });
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      { operation: "poster_pos_signature", reason: "expired_request" }, "Poster signature rejected");
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(session.token);
    expect(mocks.pair).not.toHaveBeenCalled();
  });
  it("validates input and returns only the notification contract with no cache", async () => {
    expect((await request(app).post("/api/poster-pos/poll").send({})).status).toBe(400);
    const result = await request(app).post("/api/poster-pos/poll").send(session);
    expect(result.status).toBe(200); expect(result.body).toEqual({ notifications: [] });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(mocks.poll).toHaveBeenCalledWith(session, session.token);
  });
  it("never acknowledges a payment, only an identified native notification display", async () => {
    expect((await request(app).post("/api/poster-pos/ack").send(session)).status).toBe(400);
    const result = await request(app).post("/api/poster-pos/ack").send({ ...session, id: 10, posterNotificationId: 20 });
    expect(result.body).toEqual({ ok: true });
    expect(mocks.ack).toHaveBeenCalledWith(expect.objectContaining({ account: "hotel" }), session.token, 10, 20);
  });
  it("does not return a success response after durable storage fails", async () => {
    mocks.poll.mockRejectedValue(new Error("DB failure"));
    expect((await request(app).post("/api/poster-pos/poll").send(session)).status).toBe(503);
  });
  it("requires signatures on kitchen requests before reading or claiming", async () => {
    mocks.verify.mockImplementation(() => { throw new PosterPosError(403, "Unsigned"); });
    expect((await request(app).post("/api/poster-pos/kitchen/poll").send(session)).status).toBe(403);
    expect(kitchen.poll).not.toHaveBeenCalled();
  });
  it("validates the terminal ID and attempt result contracts", async () => {
    expect((await request(app).post("/api/poster-pos/kitchen/claim").send({ ...session, orderId: 1,
      revision: "a".repeat(64), terminalOrderId: 500, manualQuantities: {} })).status).toBe(400);
    expect(kitchen.claim).not.toHaveBeenCalled();
    // An old installed module does not check the QR manual-print boundary.
    expect((await request(app).post("/api/poster-pos/kitchen/claim").send({ ...session, orderId: 1,
      revision: "a".repeat(64), terminalOrderId: 1794495120000 })).status).toBe(400);
    expect(kitchen.claim).not.toHaveBeenCalled();
    const claim = await request(app).post("/api/poster-pos/kitchen/claim").send({ ...session, orderId: 1,
      revision: "a".repeat(64), terminalOrderId: 1794495120000, manualQuantities: {} });
    expect(claim.body).toEqual({ attemptId: "b".repeat(64) });
    expect((await request(app).post("/api/poster-pos/kitchen/result").send({ ...session, orderId: 1,
      attemptId: "b".repeat(64), outcome: "printed" })).status).toBe(400);
    expect(kitchen.result).not.toHaveBeenCalled();
  });
});
