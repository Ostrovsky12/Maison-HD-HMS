import { Router } from "express";
import { db } from "@workspace/db";
import {
  subscriptionsTable,
  subscriptionInvoicesTable,
  subscriptionPaymentsTable,
  organizationsTable,
} from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import crypto from "crypto";
import { requireAuth } from "../lib/auth.js";
import { verifyLiqpaySignature, verifyFondySignature } from "../lib/payment-signatures.js";
import { invalidateEntitlements } from "../lib/entitlements.js";

const router = Router();

async function activateSubscription(invoiceId: number) {
  const [invoice] = await db
    .select()
    .from(subscriptionInvoicesTable)
    .where(eq(subscriptionInvoicesTable.id, invoiceId));

  if (!invoice) return;

  await db
    .update(subscriptionInvoicesTable)
    .set({ status: "paid", paidAt: new Date() })
    .where(eq(subscriptionInvoicesTable.id, invoiceId));

  const periodEnd = new Date();
  if (invoice.period === "yearly") periodEnd.setFullYear(periodEnd.getFullYear() + 1);
  else periodEnd.setMonth(periodEnd.getMonth() + 1);

  const existing = await db
    .select()
    .from(subscriptionsTable)
    .where(eq(subscriptionsTable.organizationId, invoice.organizationId));

  // The paid tier becomes the organization's plan, which decides module access.
  if (["basic", "pro", "enterprise", "pos"].includes(String(invoice.tier))) {
    await db
      .update(organizationsTable)
      .set({ plan: invoice.tier as any, subscriptionStatus: "active", subscriptionEndsAt: periodEnd, updatedAt: new Date() } as any)
      .where(eq(organizationsTable.id, invoice.organizationId));
    invalidateEntitlements(invoice.organizationId);
  }

  if (existing.length > 0) {
    await db
      .update(subscriptionsTable)
      .set({
        tier: invoice.tier,
        period: invoice.period,
        status: "active",
        currentPeriodStart: new Date(),
        currentPeriodEnd: periodEnd,
        updatedAt: new Date(),
      })
      .where(eq(subscriptionsTable.organizationId, invoice.organizationId));
  } else {
    await db.insert(subscriptionsTable).values({
      organizationId: invoice.organizationId,
      tier: invoice.tier,
      period: invoice.period,
      status: "active",
      currentPeriodStart: new Date(),
      currentPeriodEnd: periodEnd,
    });
  }
}

router.post("/liqpay", async (req, res) => {
  try {
    const { data, signature } = req.body || {};
    // No fallback key: an unconfigured server must reject callbacks, not accept
    // signatures made with a publicly known sandbox key.
    const privateKey = process.env.LIQPAY_PRIVATE_KEY || "";
    if (!privateKey) {
      console.error("LiqPay webhook rejected: LIQPAY_PRIVATE_KEY is not configured");
      return res.status(503).json({ error: "Payment provider not configured" });
    }
    if (!verifyLiqpaySignature(privateKey, data, signature)) {
      console.warn("LiqPay invalid signature");
      return res.status(400).json({ error: "Invalid signature" });
    }

    const decoded = JSON.parse(Buffer.from(data, "base64").toString());
    const { order_id, status } = decoded;

    const [payment] = await db
      .select()
      .from(subscriptionPaymentsTable)
      .where(eq(subscriptionPaymentsTable.externalPaymentId, order_id));

    if (!payment) return res.status(404).json({ error: "Payment not found" });
    // Replayed callback for an already-settled payment must not extend the subscription again.
    if (payment.status === "success") return res.json({ success: true, duplicate: true });

    const isSuccess = status === "success";
    await db
      .update(subscriptionPaymentsTable)
      .set({
        status: isSuccess ? "success" : "failure",
        rawResponse: decoded,
        paidAt: isSuccess ? new Date() : undefined,
      })
      .where(eq(subscriptionPaymentsTable.id, payment.id));

    if (isSuccess && payment.invoiceId) {
      await activateSubscription(payment.invoiceId);
    }

    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** Extracts and verifies a Fondy callback (protocol 1.0 flat params, or 2.0 base64 `data`). */
function parseFondyCallback(body: any, secretKey: string): Record<string, any> | null {
  if (!body || typeof body !== "object") return null;
  if (typeof body.data === "string" && typeof body.signature === "string") {
    const expected = crypto.createHash("sha1").update(`${secretKey}|${body.data}`).digest("hex");
    const given = body.signature.toLowerCase();
    if (expected.length !== given.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return null;
    const decoded = JSON.parse(Buffer.from(body.data, "base64").toString());
    return decoded?.order ?? decoded;
  }
  const params = body.response && typeof body.response === "object" ? body.response : body;
  return verifyFondySignature(secretKey, params) ? params : null;
}

router.post("/fondy", async (req, res) => {
  try {
    const secretKey = process.env.FONDY_SECRET_KEY || "";
    if (!secretKey) {
      console.error("Fondy webhook rejected: FONDY_SECRET_KEY is not configured");
      return res.status(503).json({ error: "Payment provider not configured" });
    }
    let response: Record<string, any> | null;
    try {
      response = parseFondyCallback(req.body, secretKey);
    } catch {
      response = null;
    }
    if (!response) {
      console.warn("Fondy invalid signature");
      return res.status(400).json({ error: "Invalid signature" });
    }
    const { order_id, order_status } = response;
    const isSuccess = order_status === "approved";

    const [payment] = await db
      .select()
      .from(subscriptionPaymentsTable)
      .where(eq(subscriptionPaymentsTable.externalPaymentId, order_id));

    if (!payment) return res.status(404).json({ error: "Payment not found" });
    if (payment.status === "success") return res.json({ success: true, duplicate: true });

    await db
      .update(subscriptionPaymentsTable)
      .set({
        status: isSuccess ? "success" : "failure",
        rawResponse: response,
        paidAt: isSuccess ? new Date() : undefined,
      })
      .where(eq(subscriptionPaymentsTable.id, payment.id));

    if (isSuccess && payment.invoiceId) {
      await activateSubscription(payment.invoiceId);
    }

    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Payment simulation is a sandbox-only helper. It used to let any logged-in
 * user mark any payment as paid (free subscription for any tenant).
 * Now: only when no real LiqPay key is configured, never in production unless
 * ALLOW_PAYMENT_SIMULATION=true, and only for the caller's own organization.
 */
export function paymentSimulationAllowed(): boolean {
  if (process.env.LIQPAY_PRIVATE_KEY) return false;
  if (process.env.NODE_ENV === "production") return process.env.ALLOW_PAYMENT_SIMULATION === "true";
  return true;
}

router.post("/simulate-payment", requireAuth, async (req, res) => {
  try {
    if (!paymentSimulationAllowed()) return res.status(403).json({ error: "Payment simulation is disabled" });
    const user = (req as any).user;
    const { orderId, success = true } = req.body || {};

    const [payment] = await db
      .select()
      .from(subscriptionPaymentsTable)
      .where(eq(subscriptionPaymentsTable.externalPaymentId, orderId));

    if (!payment) return res.status(404).json({ error: "Payment not found" });
    if (user.role !== "super_admin" && payment.organizationId !== user.organizationId) {
      return res.status(404).json({ error: "Payment not found" });
    }
    if (payment.status === "success") return res.json({ success: true, duplicate: true });

    await db
      .update(subscriptionPaymentsTable)
      .set({
        status: success ? "success" : "failure",
        paidAt: success ? new Date() : undefined,
      })
      .where(eq(subscriptionPaymentsTable.id, payment.id));

    if (success && payment.invoiceId) {
      await activateSubscription(payment.invoiceId);
    }

    res.json({ success: true, message: success ? "Payment simulated as successful" : "Payment simulated as failed" });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
