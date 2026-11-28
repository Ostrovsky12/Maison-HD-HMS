import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "@workspace/db";

const entitlements = vi.hoisted(() => ({ modules: [] as string[] }));
vi.mock("../lib/entitlements.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../lib/entitlements.js")>()),
  getOrgEntitlements: vi.fn(async () => ({ plan: "basic", modules: entitlements.modules })),
}));

import router from "../routes/fb-guest.js";

const app = express();
app.use(express.json());
app.use("/api/fb", router);

const tableRow = { id: 11, number: "5", location: null, organization_id: 7, group_id: null,
  org_name: "Venue", org_slug: "venue", is_minibar: false, is_24h: true, open_time: null, close_time: null };

describe("public QR ordering respects the venue's F&B module", () => {
  let client: { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
    vi.mocked(pool.query).mockResolvedValue({ rows: [tableRow] } as any);
    client = {
      query: vi.fn(async (sql: string) => (/FROM fb_tables/.test(sql) ? { rows: [tableRow] } : { rows: [] })),
      release: vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as any);
  });

  it("hides the menu when the venue has no fb module", async () => {
    entitlements.modules = ["pms"];
    const res = await request(app).get("/api/fb/public/guest-menu?tid=11");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("module_disabled");
  });

  it("rejects a guest order when the venue has no fb module and rolls back", async () => {
    entitlements.modules = ["pms"];
    const res = await request(app).post("/api/fb/public/guest-orders")
      .send({ tableId: 11, items: [{ menuItemId: 1, quantity: 1 }] });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("module_disabled");
    const statements = client.query.mock.calls.map(c => String(c[0]));
    expect(statements.some(s => /INSERT INTO fb_orders/i.test(s))).toBe(false);
    expect(statements).toContain("ROLLBACK");
    expect(client.release).toHaveBeenCalled();
  });

  it("hides the menu when the venue has F&B but not the QR ordering module", async () => {
    entitlements.modules = ["fb", "fb_pos"];
    expect((await request(app).get("/api/fb/public/guest-menu?tid=11")).status).toBe(403);
  });

  it("does not block the order at the module check when QR ordering is enabled", async () => {
    entitlements.modules = ["fb", "poster", "fb_qr"];
    const res = await request(app).post("/api/fb/public/guest-orders")
      .send({ tableId: 11, items: [{ menuItemId: 1, quantity: 1 }] });
    expect(res.body.error).not.toBe("module_disabled");
  });
});
