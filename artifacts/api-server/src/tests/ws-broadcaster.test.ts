import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { broadcastToOrganization, registerClient, unregisterClient } from "../lib/ws-broadcaster.js";
import * as broadcaster from "../lib/ws-broadcaster.js";

const fakeWs = () => ({ readyState: WebSocket.OPEN, send: vi.fn() }) as any;

describe("ws-broadcaster tenant isolation", () => {
  it("delivers organization events only to that organization's staff", () => {
    const a = fakeWs();
    const b = fakeWs();
    registerClient("u-a", 1, a);
    registerClient("u-b", 2, b);
    broadcastToOrganization(1, { type: "guest_portal_message", guestName: "Ада" });
    expect(a.send).toHaveBeenCalledOnce();
    expect(b.send).not.toHaveBeenCalled();
    unregisterClient("u-a");
    unregisterClient("u-b");
  });

  it("offers no unscoped broadcast", () => {
    expect((broadcaster as any).broadcastToAll).toBeUndefined();
  });
});
