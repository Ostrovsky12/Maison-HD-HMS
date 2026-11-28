import { Router } from "express";
import { pool } from "@workspace/db";
import { requireAuth, requireRole } from "../lib/auth.js";
import {
  assignBankTransaction,
  encryptSourceSecret,
  findSourceByPublicKey,
  generateSourceCredentials,
  ingestBankEvent,
  normalizeIban,
  notifyGuestAboutPayment,
  parseBankEvent,
  verifyBankEventSignature,
  type AppliedPayment,
  type ConfirmationSender,
} from "../lib/bank-feed.js";
import { syncPrivatSource } from "../lib/privatbank-autoclient.js";
import { dispatchInboxChannelMessage } from "../lib/inbox-channel-dispatch.js";
import { buildNbuQrPayload, buildNbuQrUrl, invoicePaymentPurpose, nbuQrPngDataUrl, validateNbuQrInput } from "../lib/nbu-qr.js";

const router = Router();
const MANAGERS = ["super_admin", "owner", "manager", "accountant"] as const;

const defaultSender: ConfirmationSender = (input) => dispatchInboxChannelMessage(input);

export async function afterApplied(orgId: number, transactionId: number, applied: AppliedPayment, notifyGuest: boolean, log?: any) {
  if (!notifyGuest) return;
  const result = await notifyGuestAboutPayment(orgId, transactionId, applied, defaultSender)
    .catch(() => "failed" as const);
  if (result === "failed") log?.warn?.({ organizationId: orgId, transactionId }, "Payment confirmation was not delivered to the guest");
}

// ─── Public: signed events from a bank notifier ──────────────────────────────
// POST /api/bank-feed/events/:publicKey
router.post("/events/:publicKey", async (req: any, res): Promise<any> => {
  const source = await findSourceByPublicKey(String(req.params.publicKey || "")).catch(() => null);
  const valid = source && verifyBankEventSignature({
    secret: source.secret,
    rawBody: req.rawBody,
    timestamp: req.headers["x-maison-timestamp"],
    signature: req.headers["x-maison-signature"],
  });
  // Same answer for unknown source and bad signature: nothing to probe.
  if (!source || !valid) return res.status(401).json({ error: "invalid_signature" });
  if (!source.isEnabled) return res.status(409).json({ error: "source_disabled" });

  const event = parseBankEvent(req.body);
  if ("error" in event) {
    // Not yet settled at the bank: acknowledge so the sender does not retry forever.
    if (event.error === "not_settled") return res.json({ ok: true, outcome: "ignored", reason: "not_settled" });
    return res.status(400).json({ error: event.error });
  }

  try {
    const result = await ingestBankEvent(source, event);
    if (result.outcome === "matched") {
      void afterApplied(source.organizationId, result.transactionId, result.applied, source.notifyGuest, req.log);
      return res.json({ ok: true, outcome: "matched", transactionId: result.transactionId, invoiceId: result.applied.invoiceId, fullyPaid: result.applied.fullyPaid });
    }
    return res.json({ ok: true, outcome: result.outcome, transactionId: result.transactionId, ...("reason" in result ? { reason: result.reason } : {}) });
  } catch (error) {
    req.log?.error?.({ err: error, sourceId: source.id }, "Bank event ingestion failed");
    // 5xx makes the notifier retry; the unique key keeps the retry safe.
    return res.status(500).json({ error: "ingest_failed" });
  }
});

// ─── Staff: sources ──────────────────────────────────────────────────────────

router.get("/sources", requireAuth, requireRole(...MANAGERS), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { rows } = await pool.query(
    `SELECT id, legal_entity_id, provider, name, public_key, account_iban, notify_guest, is_enabled, last_event_at,
            last_sync_at, sync_status, sync_error, (api_token IS NOT NULL) AS has_api_token, created_at
       FROM bank_feed_sources WHERE organization_id = $1 ORDER BY id`,
    [orgId],
  );
  res.json(rows);
});

router.post("/sources", requireAuth, requireRole("super_admin", "owner", "manager"), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { name, provider = "privatbank_autoclient", legalEntityId, accountIban, notifyGuest = true, apiToken } = req.body || {};
  if (!["privatbank_autoclient", "privatbank_notifier", "monobank", "generic"].includes(provider)) return res.status(400).json({ error: "Unknown provider" });
  const iban = normalizeIban(accountIban);
  if (iban && !/^UA\d{27}$/.test(iban)) return res.status(400).json({ error: "IBAN must be a Ukrainian IBAN (UA + 27 digits)" });
  if (provider === "privatbank_autoclient" && (!iban || typeof apiToken !== "string" || apiToken.trim().length < 10)) {
    return res.status(400).json({ error: "Для ПриватБанку потрібні IBAN рахунку і токен Автоклієнта" });
  }
  let entityId: number | null = null;
  if (legalEntityId != null) {
    const { rows } = await pool.query(`SELECT id FROM legal_entities WHERE id = $1 AND organization_id = $2`, [legalEntityId, orgId]);
    if (!rows[0]) return res.status(400).json({ error: "Legal entity not found" });
    entityId = Number(rows[0].id);
  }
  const { publicKey, secret } = generateSourceCredentials();
  const { rows } = await pool.query(
    `INSERT INTO bank_feed_sources (organization_id, legal_entity_id, provider, name, public_key, secret, account_iban, notify_guest, created_by_id, api_token)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING id, legal_entity_id, provider, name, public_key, account_iban, notify_guest, is_enabled, created_at`,
    [orgId, entityId, provider, String(name || "Банк").slice(0, 120), publicKey, encryptSourceSecret(secret), iban, notifyGuest !== false, req.user.userId ?? null,
     provider === "privatbank_autoclient" ? encryptSourceSecret(String(apiToken).trim()) : null],
  );
  const baseUrl = process.env.PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`;
  // The secret is shown once; only its encrypted form is stored.
  res.status(201).json({ ...rows[0], secret, webhookUrl: `${baseUrl}/api/bank-feed/events/${publicKey}` });
});

router.patch("/sources/:id", requireAuth, requireRole("super_admin", "owner", "manager"), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { isEnabled, notifyGuest, name } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE bank_feed_sources
        SET is_enabled = COALESCE($3, is_enabled), notify_guest = COALESCE($4, notify_guest),
            name = COALESCE($5, name), updated_at = NOW()
      WHERE id = $1 AND organization_id = $2
      RETURNING id, legal_entity_id, provider, name, public_key, account_iban, notify_guest, is_enabled, last_event_at`,
    [Number(req.params.id), orgId, typeof isEnabled === "boolean" ? isEnabled : null,
     typeof notifyGuest === "boolean" ? notifyGuest : null, typeof name === "string" ? name.slice(0, 120) : null],
  );
  if (!rows[0]) return res.status(404).json({ error: "Not found" });
  res.json(rows[0]);
});


router.post("/sources/:id/sync", requireAuth, requireRole("super_admin", "owner", "manager", "accountant"), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { rows } = await pool.query(
    `SELECT * FROM bank_feed_sources WHERE id = $1 AND organization_id = $2 AND provider = 'privatbank_autoclient'`,
    [Number(req.params.id), orgId],
  );
  if (!rows[0]) return res.status(404).json({ error: "Not found" });
  if (!rows[0].is_enabled) return res.status(409).json({ error: "source_disabled" });
  try {
    const summary = await syncPrivatSource(rows[0], (o, t, a, n) => afterApplied(o, t, a, n, req.log));
    res.json({ ok: true, ...summary });
  } catch (error: any) {
    res.status(502).json({ error: String(error?.message || "sync_failed") });
  }
});

// ─── Staff: transactions and review queue ────────────────────────────────────

router.get("/transactions", requireAuth, requireRole(...MANAGERS), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const status = typeof req.query.status === "string" && ["matched", "needs_review", "ignored"].includes(req.query.status)
    ? req.query.status : null;
  const { rows } = await pool.query(
    `SELECT t.id, t.source_id, t.amount, t.currency, t.payer_name, t.payer_iban, t.purpose, t.booked_at,
            t.match_status, t.match_reason, t.invoice_id, t.suggested_invoice_id, t.guest_notified_at, t.created_at,
            i.invoice_number, si.invoice_number AS suggested_invoice_number
       FROM bank_transactions t
       LEFT JOIN invoices i ON i.id = t.invoice_id AND i.organization_id = t.organization_id
       LEFT JOIN invoices si ON si.id = t.suggested_invoice_id AND si.organization_id = t.organization_id
      WHERE t.organization_id = $1 AND ($2::text IS NULL OR t.match_status = $2)
      ORDER BY t.created_at DESC LIMIT 200`,
    [orgId, status],
  );
  res.json(rows);
});

router.post("/transactions/:id/assign", requireAuth, requireRole(...MANAGERS), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const invoiceId = Number(req.body?.invoiceId);
  if (!Number.isInteger(invoiceId) || invoiceId <= 0) return res.status(400).json({ error: "invoiceId is required" });
  const result = await assignBankTransaction(orgId, Number(req.params.id), invoiceId, req.user.userId ?? null);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  const { rows } = await pool.query(
    `SELECT s.notify_guest FROM bank_transactions t JOIN bank_feed_sources s ON s.id = t.source_id WHERE t.id = $1`,
    [Number(req.params.id)],
  );
  void afterApplied(orgId, Number(req.params.id), result.applied, rows[0]?.notify_guest !== false, req.log);
  res.json({ ok: true, ...result.applied });
});

router.post("/transactions/:id/ignore", requireAuth, requireRole(...MANAGERS), async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { rows } = await pool.query(
    `UPDATE bank_transactions
        SET match_status = 'ignored', match_reason = 'manual_ignore', resolved_by_id = $3, resolved_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND organization_id = $2 AND match_status = 'needs_review'
      RETURNING id`,
    [Number(req.params.id), orgId, req.user.userId ?? null],
  );
  if (!rows[0]) return res.status(409).json({ error: "Transaction is not waiting for review" });
  res.json({ ok: true });
});


// ─── Staff: NBU QR for an invoice (IBAN transfer with the invoice number) ─────
// GET /api/bank-feed/invoices/:id/qr → { url, dataUrl, payload, amount, iban, purpose }
router.get("/invoices/:id/qr", requireAuth, async (req: any, res): Promise<any> => {
  const orgId = req.user.organizationId;
  const { rows } = await pool.query(
    `SELECT i.id, i.invoice_number, i.amount, COALESCE(i.paid_amount, 0) AS paid_amount, i.currency, i.status,
            le.name AS le_name, le.edrpou AS le_edrpou, le.iban AS le_iban
       FROM invoices i
       LEFT JOIN legal_entities le ON le.organization_id = i.organization_id
            AND (le.id = i.legal_entity_id OR (i.legal_entity_id IS NULL AND le.is_default = true))
      WHERE i.id = $1 AND i.organization_id = $2
      ORDER BY (le.id = i.legal_entity_id) DESC NULLS LAST
      LIMIT 1`,
    [Number(req.params.id), orgId],
  );
  const inv = rows[0];
  if (!inv) return res.status(404).json({ error: "Not found" });
  if (!["pending", "overdue"].includes(inv.status)) return res.status(409).json({ error: "Invoice is not open" });
  if (String(inv.currency || "UAH").toUpperCase() !== "UAH") return res.status(409).json({ error: "QR supports UAH only" });
  const amount = Math.round((Number(inv.amount) - Number(inv.paid_amount)) * 100) / 100;
  const input = {
    recipientName: String(inv.le_name || ""),
    iban: normalizeIban(inv.le_iban) || "",
    taxId: String(inv.le_edrpou || "").replace(/\D/g, ""),
    amount,
    purpose: invoicePaymentPurpose(String(inv.invoice_number)),
  };
  const problem = validateNbuQrInput(input);
  if (problem) return res.status(422).json({ error: problem, message: "Заповніть назву, ЄДРПОУ/ІПН та IBAN юрособи для цього рахунку" });
  const payload = buildNbuQrPayload(input);
  const url = buildNbuQrUrl(payload);
  res.json({ url, dataUrl: await nbuQrPngDataUrl(url), payload, amount, iban: input.iban, purpose: input.purpose });
});

export default router;
