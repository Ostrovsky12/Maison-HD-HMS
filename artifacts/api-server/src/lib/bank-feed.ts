/**
 * Bank feed: incoming IBAN transfers → invoice paid → guest confirmation.
 *
 * Flow: the guest pays by QR (maisonhd-paynow) with the invoice number in the
 * payment purpose → a bank notifier (e.g. privatbank-payment-notifier) posts a
 * signed event here → we store the transaction once, match it to exactly one
 * open invoice and apply the payment.
 *
 * Safety rules:
 *  - The "paid" mark is set only by deterministic code on an exact match
 *    (invoice number in the purpose, same currency, amount not above the
 *    remaining balance, same legal entity / IBAN when known). Never by an LLM.
 *  - Everything else goes to a review queue for a manager.
 *  - Each bank transaction is applied at most once (unique key per source).
 */
import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { encrypt, decrypt } from "./encrypt.js";

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

// ─── Schema ──────────────────────────────────────────────────────────────────

export const BANK_FEED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bank_feed_sources (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  legal_entity_id INTEGER,
  provider VARCHAR(40) NOT NULL DEFAULT 'privatbank_notifier',
  name VARCHAR(120) NOT NULL DEFAULT 'Bank feed',
  public_key VARCHAR(64) NOT NULL UNIQUE,
  secret TEXT NOT NULL,
  account_iban VARCHAR(40),
  notify_guest BOOLEAN NOT NULL DEFAULT true,
  is_enabled BOOLEAN NOT NULL DEFAULT true,
  last_event_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bank_feed_sources_org_idx ON bank_feed_sources(organization_id);
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS api_token TEXT;
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ;
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS sync_status VARCHAR(20);
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS sync_error TEXT;

CREATE TABLE IF NOT EXISTS bank_transactions (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES bank_feed_sources(id) ON DELETE CASCADE,
  external_id VARCHAR(128) NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  currency VARCHAR(3) NOT NULL DEFAULT 'UAH',
  account_iban VARCHAR(40),
  payer_name TEXT,
  payer_iban VARCHAR(40),
  payer_tax_id VARCHAR(20),
  purpose TEXT,
  booked_at TIMESTAMPTZ,
  match_status VARCHAR(20) NOT NULL DEFAULT 'needs_review',
  match_reason VARCHAR(60),
  invoice_id INTEGER,
  suggested_invoice_id INTEGER,
  payment_id INTEGER,
  guest_notified_at TIMESTAMPTZ,
  resolved_by_id INTEGER,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT bank_transactions_source_external_uq UNIQUE (source_id, external_id)
);
CREATE INDEX IF NOT EXISTS bank_transactions_org_status_idx ON bank_transactions(organization_id, match_status);
`;

export async function ensureBankFeedSchema(db: Queryable = pool as any): Promise<void> {
  await db.query(BANK_FEED_SCHEMA_SQL);
}

// ─── Signature ───────────────────────────────────────────────────────────────

/** Max clock skew between the notifier and us; also limits replay. */
export const SIGNATURE_TOLERANCE_SEC = 300;

export function signBankEvent(secret: string, timestamp: string, rawBody: Buffer | string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
}

/**
 * Header contract for notifiers:
 *   X-Maison-Timestamp: unix seconds
 *   X-Maison-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>." + raw body)>
 */
export function verifyBankEventSignature(input: {
  secret: string | null | undefined;
  rawBody: Buffer | undefined;
  timestamp: unknown;
  signature: unknown;
  nowSec?: number;
}): boolean {
  const { secret, rawBody, timestamp, signature } = input;
  if (!secret || !rawBody || typeof timestamp !== "string" || typeof signature !== "string") return false;
  if (!/^\d{9,11}$/.test(timestamp)) return false;
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > SIGNATURE_TOLERANCE_SEC) return false;
  const expected = Buffer.from(signBankEvent(secret, timestamp, rawBody));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// ─── Event parsing ───────────────────────────────────────────────────────────

export type BankEvent = {
  externalId: string;
  amount: number;
  currency: string;
  direction: "credit" | "debit";
  accountIban: string | null;
  payerName: string | null;
  payerIban: string | null;
  payerTaxId: string | null;
  purpose: string;
  bookedAt: Date | null;
};

const str = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
export const normalizeIban = (v: unknown) => {
  const s = str(v, 64);
  return s ? s.replace(/\s+/g, "").toUpperCase() : null;
};

/** ISO strings, or PrivatBank "DD.MM.YYYY[ HH:MM[:SS]]" (Kyiv local time). */
export function parseBankDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const m = value.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  const d = m ? new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}+02:00`) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Accepts the generic notifier shape. Field aliases cover the PrivatBank
 * statement names (SUM, CCY, OSND, AUT_CNTR_NAM, AUT_CNTR_ACC, AUT_CNTR_CRF,
 * TRANTYPE C/D, ID/REF) so a notifier can forward rows with little mapping.
 */
export function parseBankEvent(body: any): BankEvent | { error: string } {
  if (!body || typeof body !== "object") return { error: "invalid_body" };
  // PrivatBank recommends REF + REFN as the unique operation id.
  const privatId = str(body.REF, 64) && str(body.REFN, 64) ? `${str(body.REF, 64)}${str(body.REFN, 64)}` : null;
  const externalId = str(body.id ?? body.transactionId, 128) ?? privatId ?? str(body.ID ?? body.REF, 128);
  if (!externalId) return { error: "missing_id" };
  if (typeof body.PR_PR === "string" && body.PR_PR && body.PR_PR.toLowerCase() !== "r") return { error: "not_settled" };
  const amount = Number(String(body.amount ?? body.SUM_E ?? body.SUM ?? "").replace(/\s/g, "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return { error: "invalid_amount" };
  const currency = (str(body.currency ?? body.CCY, 3) || "UAH").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: "invalid_currency" };
  const rawDirection = String(body.direction ?? body.TRANTYPE ?? "credit").toLowerCase();
  const direction = rawDirection === "c" || rawDirection === "credit" || rawDirection === "in" ? "credit"
    : rawDirection === "d" || rawDirection === "debit" || rawDirection === "out" ? "debit" : null;
  if (!direction) return { error: "invalid_direction" };
  const bookedAt = parseBankDate(body.bookedAt ?? body.date ?? body.DATE_TIME_DAT_OD_TIM_P ?? body.DAT_OD);
  return {
    externalId,
    amount: Math.round(amount * 100) / 100,
    currency,
    direction,
    accountIban: normalizeIban(body.accountIban ?? body.AUT_MY_ACC),
    payerName: str(body.payerName ?? body.AUT_CNTR_NAM, 255),
    payerIban: normalizeIban(body.payerIban ?? body.AUT_CNTR_ACC),
    payerTaxId: str(body.payerTaxId ?? body.AUT_CNTR_CRF, 20),
    purpose: str(body.purpose ?? body.OSND, 1000) || "",
    bookedAt,
  };
}

// ─── Matching ────────────────────────────────────────────────────────────────

// Cyrillic letters that look like Latin ones, so "Р-2026-0042" (Cyrillic Р)
// matches "P-2026-0042" typed in a banking app, and vice versa.
const LOOKALIKE: Record<string, string> = {
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P",
  "С": "C", "Т": "T", "Х": "X", "І": "I", "У": "Y",
};

/** Upper-case, Cyrillic look-alikes → Latin, keep only letters/digits. */
export function normalizeReference(value: string): string {
  return value
    .toUpperCase()
    .replace(/[АВЕКМНОРСТХІУ]/g, (ch) => LOOKALIKE[ch] || ch)
    .replace(/[^A-Z0-9А-ЯЇЄҐ]/g, "");
}

/**
 * True when the invoice number appears in the purpose as a whole token: the
 * characters around it (after normalisation of separators) are not digits,
 * so "P-2026-0001" does not match "P-2026-00012".
 */
export function purposeMentionsInvoice(purpose: string, invoiceNumber: string): boolean {
  const ref = normalizeReference(invoiceNumber);
  if (ref.length < 4 || !/\d/.test(ref)) return false;
  // Tokenise the purpose on whitespace and punctuation other than - / _ .
  const tokens = purpose.split(/[\s,;:()«»"'№#]+/).map(normalizeReference).filter(Boolean);
  if (tokens.some((t) => t === ref)) return true;
  // Also allow the number glued to a prefix word, e.g. "рахунокР-2026-0042".
  const joined = normalizeReference(purpose);
  let from = 0;
  for (;;) {
    const at = joined.indexOf(ref, from);
    if (at < 0) return false;
    const before = joined[at - 1];
    const after = joined[at + ref.length];
    const digitBefore = before !== undefined && /\d/.test(before);
    const digitAfter = after !== undefined && /\d/.test(after);
    if (!digitBefore && !digitAfter) return true;
    from = at + 1;
  }
}

export type OpenInvoice = {
  id: number;
  invoiceNumber: string;
  amount: number;
  paidAmount: number;
  currency: string;
  legalEntityId: number | null;
  legalEntityIban: string | null;
};

export type MatchDecision =
  | { status: "matched"; invoiceId: number; full: boolean; reason: "exact_reference" }
  | { status: "needs_review"; reason: string; invoiceId?: number; suggestedInvoiceId?: number }
  | { status: "ignored"; reason: string };

const remaining = (inv: OpenInvoice) => Math.round((inv.amount - inv.paidAmount) * 100) / 100;

export function decideMatch(
  event: BankEvent,
  source: { legalEntityId: number | null; accountIban: string | null },
  invoices: OpenInvoice[],
): MatchDecision {
  if (event.direction !== "credit") return { status: "ignored", reason: "outgoing_transfer" };

  const receivingIban = event.accountIban || source.accountIban;
  if (source.accountIban && event.accountIban && source.accountIban !== event.accountIban) {
    return { status: "ignored", reason: "other_account" };
  }

  const referenced = invoices.filter((inv) => purposeMentionsInvoice(event.purpose, inv.invoiceNumber));
  if (referenced.length === 0) {
    const sameAmount = invoices.filter((inv) => inv.currency === event.currency && Math.abs(remaining(inv) - event.amount) < 0.005);
    return sameAmount.length === 1
      ? { status: "needs_review", reason: "no_reference_amount_match", suggestedInvoiceId: sameAmount[0].id }
      : { status: "needs_review", reason: "no_reference" };
  }
  if (referenced.length > 1) return { status: "needs_review", reason: "several_invoices" };

  const inv = referenced[0];
  const base = { invoiceId: inv.id };
  if (inv.currency !== event.currency) return { status: "needs_review", reason: "currency_mismatch", ...base };
  if (source.legalEntityId && inv.legalEntityId && source.legalEntityId !== inv.legalEntityId) {
    return { status: "needs_review", reason: "other_legal_entity", ...base };
  }
  if (receivingIban && inv.legalEntityIban && normalizeIban(inv.legalEntityIban) !== receivingIban) {
    return { status: "needs_review", reason: "other_legal_entity", ...base };
  }
  const left = remaining(inv);
  if (left <= 0) return { status: "needs_review", reason: "already_paid", ...base };
  if (event.amount > left + 0.005) return { status: "needs_review", reason: "overpayment", ...base };
  return { status: "matched", invoiceId: inv.id, full: Math.abs(left - event.amount) < 0.005, reason: "exact_reference" };
}

// ─── Persistence ─────────────────────────────────────────────────────────────

export type BankSource = {
  id: number;
  organizationId: number;
  legalEntityId: number | null;
  accountIban: string | null;
  notifyGuest: boolean;
  isEnabled: boolean;
  secret: string;
};

export function generateSourceCredentials() {
  return {
    publicKey: crypto.randomBytes(16).toString("hex"),
    secret: crypto.randomBytes(32).toString("base64url"),
  };
}

export async function findSourceByPublicKey(publicKey: string, db: Queryable = pool as any): Promise<BankSource | null> {
  if (!/^[0-9a-f]{32}$/.test(publicKey)) return null;
  const { rows } = await db.query(`SELECT * FROM bank_feed_sources WHERE public_key = $1 LIMIT 1`, [publicKey]);
  const row = rows[0];
  if (!row) return null;
  let secret: string | null = null;
  try { secret = decrypt(row.secret); } catch { secret = null; }
  if (!secret) return null;
  return {
    id: Number(row.id),
    organizationId: Number(row.organization_id),
    legalEntityId: row.legal_entity_id == null ? null : Number(row.legal_entity_id),
    accountIban: normalizeIban(row.account_iban),
    notifyGuest: row.notify_guest !== false,
    isEnabled: row.is_enabled !== false,
    secret,
  };
}

export const encryptSourceSecret = (secret: string) => encrypt(secret)!;

async function loadOpenInvoices(db: Queryable, orgId: number, invoiceId?: number): Promise<OpenInvoice[]> {
  const { rows } = await db.query(
    `SELECT i.id, i.invoice_number, i.amount, COALESCE(i.paid_amount, 0) AS paid_amount, i.currency,
            i.legal_entity_id, le.iban AS legal_entity_iban
       FROM invoices i
       LEFT JOIN legal_entities le ON le.id = i.legal_entity_id AND le.organization_id = i.organization_id
      WHERE i.organization_id = $1
        AND i.status IN ('pending', 'overdue')
        AND ($2::int IS NULL OR i.id = $2)
      ORDER BY i.created_at DESC
      LIMIT 1000`,
    [orgId, invoiceId ?? null],
  );
  return rows.map((r: any) => ({
    id: Number(r.id),
    invoiceNumber: String(r.invoice_number || ""),
    amount: Number(r.amount || 0),
    paidAmount: Number(r.paid_amount || 0),
    currency: String(r.currency || "UAH").toUpperCase(),
    legalEntityId: r.legal_entity_id == null ? null : Number(r.legal_entity_id),
    legalEntityIban: r.legal_entity_iban || null,
  }));
}

export type AppliedPayment = {
  invoiceId: number;
  invoiceNumber: string;
  bookingId: number | null;
  amount: number;
  paidTotal: number;
  invoiceAmount: number;
  remaining: number;
  currency: string;
  fullyPaid: boolean;
  bookingConfirmed: boolean;
  paymentId: number;
};

/**
 * Applies a bank transaction to an invoice inside one DB transaction.
 * Idempotent on the bank transaction: a second call does nothing.
 */
export async function applyBankPaymentToInvoice(
  client: Queryable,
  input: { orgId: number; transactionId: number; invoiceId: number; amount: number; currency: string; legalEntityId: number | null; reference: string },
): Promise<AppliedPayment | null> {
  const locked = await client.query(
    `SELECT * FROM invoices WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
    [input.invoiceId, input.orgId],
  );
  const invoice = locked.rows[0];
  if (!invoice || !["pending", "overdue"].includes(String(invoice.status))) return null;
  const invoiceAmount = Number(invoice.amount || 0);
  const previousPaid = Number(invoice.paid_amount || 0);
  const targetPaid = Math.round((previousPaid + input.amount) * 100) / 100;
  if (targetPaid > invoiceAmount + 0.005) return null;

  const eventKey = `bank-tx:${input.transactionId}`;
  const inserted = await client.query(
    `INSERT INTO payment_events
       (organization_id, source_type, source_id, event_key, previous_amount, target_amount, delta_amount, currency, status, payload)
     VALUES ($1, 'hotel_folio', $2, $3, $4, $5, $6, $7, 'applied', $8)
     ON CONFLICT (organization_id, event_key) DO NOTHING
     RETURNING id`,
    [input.orgId, `invoice:${input.invoiceId}`, eventKey, previousPaid.toFixed(2), targetPaid.toFixed(2),
     input.amount.toFixed(2), input.currency, JSON.stringify({ bankTransactionId: input.transactionId, method: "iban_transfer" })],
  );
  if (!inserted.rows[0]) return null;

  const fullyPaid = targetPaid >= invoiceAmount - 0.005;
  await client.query(
    `UPDATE invoices
        SET paid_amount = $1,
            status = CASE WHEN $2 THEN 'paid'::invoice_status ELSE status END,
            payment_method = 'bank_transfer',
            paid_at = CASE WHEN $2 THEN NOW() ELSE paid_at END,
            updated_at = NOW()
      WHERE id = $3 AND organization_id = $4`,
    [targetPaid.toFixed(2), fullyPaid, input.invoiceId, input.orgId],
  );

  const bookingId = invoice.booking_id == null ? null : Number(invoice.booking_id);
  const payment = await client.query(
    `INSERT INTO payments (booking_id, organization_id, invoice_id, legal_entity_id, amount, method, status,
                           description, payment_type, external_id, reference, currency, processed_at)
     VALUES ($1, $2, $3, $4, $5, 'bank_transfer', 'completed', $6, $7, $8, $9, $10, NOW())
     RETURNING id`,
    [bookingId, input.orgId, input.invoiceId, invoice.legal_entity_id ?? input.legalEntityId, input.amount.toFixed(2),
     `Оплата рахунку № ${invoice.invoice_number} (банківський переказ)`, fullyPaid ? "payment" : "partial",
     eventKey, input.reference.slice(0, 250), input.currency],
  );

  let bookingConfirmed = false;
  if (bookingId) {
    const updated = await client.query(
      `UPDATE bookings
          SET payment_status = CASE WHEN $3 THEN 'paid'::payment_status ELSE 'partial'::payment_status END,
              status = CASE WHEN $3 AND status = 'pending' THEN 'confirmed'::booking_status ELSE status END,
              updated_at = NOW()
        WHERE id = $1 AND organization_id = $2
        RETURNING status`,
      [bookingId, input.orgId, fullyPaid],
    );
    bookingConfirmed = fullyPaid && updated.rows[0]?.status === "confirmed";
  }

  return {
    invoiceId: input.invoiceId,
    invoiceNumber: String(invoice.invoice_number),
    bookingId,
    amount: input.amount,
    paidTotal: targetPaid,
    invoiceAmount,
    remaining: Math.max(0, Math.round((invoiceAmount - targetPaid) * 100) / 100),
    currency: input.currency,
    fullyPaid,
    bookingConfirmed,
    paymentId: Number(payment.rows[0].id),
  };
}

export type IngestResult =
  | { outcome: "duplicate"; transactionId: number }
  | { outcome: "ignored" | "needs_review"; transactionId: number; reason: string }
  | { outcome: "matched"; transactionId: number; applied: AppliedPayment };

/** Stores the event once and, on an exact match, applies the payment. */
export async function ingestBankEvent(source: BankSource, event: BankEvent, db: { connect: () => Promise<any> } = pool as any): Promise<IngestResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO bank_transactions
         (organization_id, source_id, external_id, amount, currency, account_iban, payer_name, payer_iban,
          payer_tax_id, purpose, booked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (source_id, external_id) DO NOTHING
       RETURNING id`,
      [source.organizationId, source.id, event.externalId, event.amount.toFixed(2), event.currency,
       event.accountIban, event.payerName, event.payerIban, event.payerTaxId, event.purpose, event.bookedAt],
    );
    await client.query(`UPDATE bank_feed_sources SET last_event_at = NOW() WHERE id = $1`, [source.id]);
    if (!inserted.rows[0]) {
      const existing = await client.query(
        `SELECT id FROM bank_transactions WHERE source_id = $1 AND external_id = $2`, [source.id, event.externalId]);
      await client.query("COMMIT");
      return { outcome: "duplicate", transactionId: Number(existing.rows[0]?.id) };
    }
    const transactionId = Number(inserted.rows[0].id);

    const invoices = event.direction === "credit" ? await loadOpenInvoices(client, source.organizationId) : [];
    const decision = decideMatch(event, source, invoices);

    if (decision.status === "matched") {
      const applied = await applyBankPaymentToInvoice(client, {
        orgId: source.organizationId, transactionId, invoiceId: decision.invoiceId, amount: event.amount,
        currency: event.currency, legalEntityId: source.legalEntityId, reference: event.purpose,
      });
      if (applied) {
        await client.query(
          `UPDATE bank_transactions SET match_status = 'matched', match_reason = $2, invoice_id = $3, payment_id = $4, updated_at = NOW()
            WHERE id = $1`,
          [transactionId, decision.reason, applied.invoiceId, applied.paymentId],
        );
        await client.query("COMMIT");
        return { outcome: "matched", transactionId, applied };
      }
      await client.query(
        `UPDATE bank_transactions SET match_status = 'needs_review', match_reason = 'apply_conflict', suggested_invoice_id = $2, updated_at = NOW() WHERE id = $1`,
        [transactionId, decision.invoiceId],
      );
      await client.query("COMMIT");
      return { outcome: "needs_review", transactionId, reason: "apply_conflict" };
    }

    await client.query(
      `UPDATE bank_transactions SET match_status = $2, match_reason = $3, suggested_invoice_id = $4, updated_at = NOW() WHERE id = $1`,
      [transactionId, decision.status, decision.reason,
       decision.status === "needs_review" ? (decision.invoiceId ?? decision.suggestedInvoiceId ?? null) : null],
    );
    // Do not keep payer details of transfers that have nothing to do with the hotel.
    if (decision.status === "ignored") {
      await client.query(
        `UPDATE bank_transactions SET payer_name = NULL, payer_iban = NULL, payer_tax_id = NULL, purpose = NULL WHERE id = $1`,
        [transactionId],
      );
    }
    await client.query("COMMIT");
    return { outcome: decision.status, transactionId, reason: decision.reason };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Manager confirms a review item against a chosen invoice. */
export async function assignBankTransaction(
  orgId: number, transactionId: number, invoiceId: number, userId: number | null,
  db: { connect: () => Promise<any> } = pool as any,
): Promise<{ ok: true; applied: AppliedPayment } | { ok: false; error: string; status: number }> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT t.*, s.legal_entity_id AS source_legal_entity_id
         FROM bank_transactions t JOIN bank_feed_sources s ON s.id = t.source_id
        WHERE t.id = $1 AND t.organization_id = $2 FOR UPDATE OF t`,
      [transactionId, orgId],
    );
    const tx = rows[0];
    if (!tx) { await client.query("ROLLBACK"); return { ok: false, error: "Not found", status: 404 }; }
    if (tx.match_status !== "needs_review") {
      await client.query("ROLLBACK");
      return { ok: false, error: "Transaction is not waiting for review", status: 409 };
    }
    const invoices = await loadOpenInvoices(client, orgId, invoiceId);
    const inv = invoices[0];
    if (!inv) { await client.query("ROLLBACK"); return { ok: false, error: "Invoice is not open", status: 409 }; }
    if (inv.currency !== String(tx.currency).toUpperCase()) {
      await client.query("ROLLBACK");
      return { ok: false, error: "Currency differs from the invoice", status: 409 };
    }
    const amount = Number(tx.amount);
    if (amount > remaining(inv) + 0.005) {
      await client.query("ROLLBACK");
      return { ok: false, error: "Amount is above the invoice balance", status: 409 };
    }
    const applied = await applyBankPaymentToInvoice(client, {
      orgId, transactionId, invoiceId, amount, currency: inv.currency,
      legalEntityId: tx.source_legal_entity_id == null ? null : Number(tx.source_legal_entity_id),
      reference: String(tx.purpose || ""),
    });
    if (!applied) { await client.query("ROLLBACK"); return { ok: false, error: "Payment could not be applied", status: 409 }; }
    await client.query(
      `UPDATE bank_transactions
          SET match_status = 'matched', match_reason = 'manual', invoice_id = $2, payment_id = $3,
              resolved_by_id = $4, resolved_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [transactionId, invoiceId, applied.paymentId, userId],
    );
    await client.query("COMMIT");
    return { ok: true, applied };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ─── Guest confirmation ──────────────────────────────────────────────────────

const money = (n: number, currency: string) =>
  `${n.toLocaleString("uk-UA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === "UAH" ? "грн" : currency}`;

const formatDate = (d: unknown) => {
  if (!d) return "";
  const s = String(d instanceof Date ? d.toISOString() : d).slice(0, 10);
  const [y, m, day] = s.split("-");
  return y && m && day ? `${day}.${m}.${y}` : s;
};

/** Text is built only from system data; nothing here is generated by a model. */
export function buildPaymentConfirmationText(p: AppliedPayment, booking: {
  confirmationNo?: string | null; checkIn?: unknown; checkOut?: unknown; checkinTime?: string | null; unitName?: string | null;
} | null): string {
  const lines: string[] = [];
  lines.push(`Дякуємо! Ми отримали оплату ${money(p.amount, p.currency)} за рахунком № ${p.invoiceNumber}.`);
  if (booking) {
    const what = [booking.unitName, booking.confirmationNo ? `бронювання № ${booking.confirmationNo}` : null].filter(Boolean).join(", ");
    if (booking.checkIn && booking.checkOut) {
      lines.push(`${p.bookingConfirmed ? "Ваше бронювання підтверджено" : "Бронювання"}${what ? ` (${what})` : ""}: ${formatDate(booking.checkIn)} – ${formatDate(booking.checkOut)}.`);
    }
    if (booking.checkinTime) lines.push(`Заїзд з ${booking.checkinTime}.`);
  }
  lines.push(p.remaining > 0
    ? `Залишок до сплати: ${money(p.remaining, p.currency)}.`
    : "Рахунок сплачено повністю.");
  return lines.join("\n");
}

export type ConfirmationSender = (input: {
  organizationId: number; channel: "telegram" | "instagram"; recipientId: string; text: string;
}) => Promise<{ providerMessageId: string | null }>;

/**
 * Sends the confirmation into the guest's latest chat about this booking
 * (Telegram or Instagram, the channels with automatic dispatch today) and
 * records it in the inbox. Failures never undo the payment.
 */
export async function notifyGuestAboutPayment(
  orgId: number, transactionId: number, applied: AppliedPayment, send: ConfirmationSender,
  db: Queryable = pool as any,
): Promise<"sent" | "no_conversation" | "failed"> {
  if (!applied.bookingId) return "no_conversation";
  const bookingRows = await db.query(
    `SELECT b.confirmation_no, b.check_in, b.check_out, b.checkin_time, u.name AS unit_name
       FROM bookings b LEFT JOIN units u ON u.id = b.unit_id
      WHERE b.id = $1 AND b.organization_id = $2`,
    [applied.bookingId, orgId],
  ).catch(() => ({ rows: [] as any[] }));
  const b = bookingRows.rows[0];
  const conv = await db.query(
    `SELECT id, channel, external_id FROM conversations
      WHERE organization_id = $1 AND booking_id = $2 AND channel IN ('telegram', 'instagram')
        AND external_id IS NOT NULL
      ORDER BY last_message_at DESC LIMIT 1`,
    [orgId, applied.bookingId],
  );
  const c = conv.rows[0];
  if (!c) return "no_conversation";
  const text = buildPaymentConfirmationText(applied, b ? {
    confirmationNo: b.confirmation_no, checkIn: b.check_in, checkOut: b.check_out,
    checkinTime: b.checkin_time, unitName: b.unit_name,
  } : null);
  try {
    const result = await send({ organizationId: orgId, channel: c.channel, recipientId: String(c.external_id), text });
    await db.query(
      `INSERT INTO messages (conversation_id, direction, message_type, content, is_read, is_ai_generated, external_message_id, sender_name, metadata)
       VALUES ($1, 'outbound', 'text', $2, true, false, $3, 'Maison HD', $4)`,
      [c.id, text, result.providerMessageId, JSON.stringify({ kind: "payment_confirmation", bankTransactionId: String(transactionId) })],
    );
    await db.query(
      `UPDATE conversations SET last_message_at = NOW(), last_message_preview = $2, updated_at = NOW() WHERE id = $1`,
      [c.id, text.slice(0, 200)],
    );
    await db.query(`UPDATE bank_transactions SET guest_notified_at = NOW() WHERE id = $1`, [transactionId]);
    return "sent";
  } catch {
    return "failed";
  }
}
