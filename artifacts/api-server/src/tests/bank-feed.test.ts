import { describe, expect, it } from "vitest";
import {
  buildPaymentConfirmationText,
  decideMatch,
  ingestBankEvent,
  normalizeReference,
  parseBankEvent,
  purposeMentionsInvoice,
  signBankEvent,
  verifyBankEventSignature,
  type BankEvent,
  type BankSource,
  type OpenInvoice,
} from "../lib/bank-feed.js";

const now = 1_764_331_200; // 2025-11-28T12:00:00Z

describe("bank event signature", () => {
  const secret = "s3cret-s3cret-s3cret";
  const body = Buffer.from('{"id":"1","amount":100}');
  const ts = String(now);

  it("accepts the HMAC of timestamp and raw body", () => {
    const signature = signBankEvent(secret, ts, body);
    expect(verifyBankEventSignature({ secret, rawBody: body, timestamp: ts, signature, nowSec: now })).toBe(true);
  });

  it("rejects a wrong secret, changed body, missing parts and old timestamps", () => {
    const signature = signBankEvent(secret, ts, body);
    expect(verifyBankEventSignature({ secret: "other", rawBody: body, timestamp: ts, signature, nowSec: now })).toBe(false);
    expect(verifyBankEventSignature({ secret, rawBody: Buffer.from("{}"), timestamp: ts, signature, nowSec: now })).toBe(false);
    expect(verifyBankEventSignature({ secret, rawBody: undefined, timestamp: ts, signature, nowSec: now })).toBe(false);
    expect(verifyBankEventSignature({ secret, rawBody: body, timestamp: undefined, signature, nowSec: now })).toBe(false);
    expect(verifyBankEventSignature({ secret, rawBody: body, timestamp: ts, signature, nowSec: now + 301 })).toBe(false);
    expect(verifyBankEventSignature({ secret: null, rawBody: body, timestamp: ts, signature, nowSec: now })).toBe(false);
  });
});

describe("parseBankEvent", () => {
  it("reads the generic shape", () => {
    const e = parseBankEvent({ id: "tx-1", amount: "1500.50", currency: "uah", direction: "credit", purpose: "Оплата Р-2026-0042", accountIban: "UA21 3052 9900 0002 6006 0000 0000 1" });
    expect(e).toMatchObject({ externalId: "tx-1", amount: 1500.5, currency: "UAH", direction: "credit", accountIban: "UA213052990000026006000000001" });
  });

  it("reads PrivatBank statement field names", () => {
    const e = parseBankEvent({ ID: "777", SUM: "2000,00", CCY: "UAH", TRANTYPE: "C", OSND: "рахунок P-2026-0001", AUT_CNTR_NAM: "Іван", AUT_CNTR_CRF: "1234567890" });
    expect(e).toMatchObject({ externalId: "777", amount: 2000, direction: "credit", purpose: "рахунок P-2026-0001", payerName: "Іван", payerTaxId: "1234567890" });
  });

  it("rejects events without id or with a bad amount", () => {
    expect(parseBankEvent({ amount: 10 })).toEqual({ error: "missing_id" });
    expect(parseBankEvent({ id: "1", amount: -5 })).toEqual({ error: "invalid_amount" });
    expect(parseBankEvent({ id: "1", amount: 5, direction: "sideways" })).toEqual({ error: "invalid_direction" });
  });
});

describe("invoice reference in the payment purpose", () => {
  it("treats Cyrillic and Latin look-alikes as the same", () => {
    expect(normalizeReference("Р-2026-0042")).toBe(normalizeReference("P-2026-0042"));
  });

  it("finds the number with any separators or a glued prefix", () => {
    expect(purposeMentionsInvoice("Оплата за рахунком № Р-2026-0042, без ПДВ", "Р-2026-0042")).toBe(true);
    expect(purposeMentionsInvoice("оплата P 2026 0042", "Р-2026-0042")).toBe(true);
    expect(purposeMentionsInvoice("рахунокР-2026-0042", "Р-2026-0042")).toBe(true);
  });

  it("does not match a longer number or a missing one", () => {
    expect(purposeMentionsInvoice("Оплата Р-2026-00421", "Р-2026-0042")).toBe(false);
    expect(purposeMentionsInvoice("Оплата 1Р-2026-0042", "Р-2026-0042")).toBe(false);
    expect(purposeMentionsInvoice("Оплата проживання", "Р-2026-0042")).toBe(false);
    expect(purposeMentionsInvoice("будь-що", "12")).toBe(false);
  });
});

const event = (over: Partial<BankEvent> = {}): BankEvent => ({
  externalId: "tx-1", amount: 3000, currency: "UAH", direction: "credit", accountIban: null,
  payerName: "Гість", payerIban: null, payerTaxId: null, purpose: "Оплата рахунку Р-2026-0042", bookedAt: null, ...over,
});
const invoice = (over: Partial<OpenInvoice> = {}): OpenInvoice => ({
  id: 42, invoiceNumber: "Р-2026-0042", amount: 3000, paidAmount: 0, currency: "UAH",
  legalEntityId: 1, legalEntityIban: "UA213052990000026006000000001", ...over,
});
const source = { legalEntityId: 1, accountIban: "UA213052990000026006000000001" };

describe("decideMatch", () => {
  it("matches exactly one referenced invoice with the full balance", () => {
    expect(decideMatch(event(), source, [invoice(), invoice({ id: 7, invoiceNumber: "Р-2026-0007" })]))
      .toEqual({ status: "matched", invoiceId: 42, full: true, reason: "exact_reference" });
  });

  it("applies a partial payment but never an overpayment", () => {
    expect(decideMatch(event({ amount: 1000 }), source, [invoice()])).toMatchObject({ status: "matched", full: false });
    expect(decideMatch(event({ amount: 3000.01 }), source, [invoice()])).toMatchObject({ status: "needs_review", reason: "overpayment" });
    expect(decideMatch(event({ amount: 2000 }), source, [invoice({ paidAmount: 1500 })])).toMatchObject({ status: "needs_review", reason: "overpayment" });
  });

  it("sends unclear cases to review", () => {
    expect(decideMatch(event({ purpose: "оплата" }), source, [invoice()]))
      .toEqual({ status: "needs_review", reason: "no_reference_amount_match", suggestedInvoiceId: 42 });
    expect(decideMatch(event({ purpose: "оплата", amount: 1 }), source, [invoice()]))
      .toEqual({ status: "needs_review", reason: "no_reference" });
    expect(decideMatch(event({ purpose: "Р-2026-0042 і Р-2026-0007" }), source, [invoice(), invoice({ id: 7, invoiceNumber: "Р-2026-0007" })]))
      .toMatchObject({ status: "needs_review", reason: "several_invoices" });
    expect(decideMatch(event({ currency: "EUR" }), source, [invoice()])).toMatchObject({ status: "needs_review", reason: "currency_mismatch" });
    expect(decideMatch(event(), { legalEntityId: 2, accountIban: null }, [invoice()])).toMatchObject({ status: "needs_review", reason: "other_legal_entity" });
    expect(decideMatch(event({ accountIban: "UA903052990000026001000000002" }), { legalEntityId: null, accountIban: null }, [invoice()]))
      .toMatchObject({ status: "needs_review", reason: "other_legal_entity" });
  });

  it("ignores outgoing transfers and other accounts", () => {
    expect(decideMatch(event({ direction: "debit" }), source, [invoice()])).toEqual({ status: "ignored", reason: "outgoing_transfer" });
    expect(decideMatch(event({ accountIban: "UA903052990000026001000000002" }), source, [invoice()])).toEqual({ status: "ignored", reason: "other_account" });
  });
});

describe("buildPaymentConfirmationText", () => {
  const applied = {
    invoiceId: 42, invoiceNumber: "Р-2026-0042", bookingId: 5, amount: 3000, paidTotal: 3000, invoiceAmount: 3000,
    remaining: 0, currency: "UAH", fullyPaid: true, bookingConfirmed: true, paymentId: 1,
  };

  it("uses only system data", () => {
    const text = buildPaymentConfirmationText(applied, { confirmationNo: "MH-77", checkIn: "2026-12-30", checkOut: "2027-01-02", checkinTime: "14:00", unitName: "Будинок 3" });
    expect(text).toContain("за рахунком № Р-2026-0042");
    expect(text).toContain("Ваше бронювання підтверджено (Будинок 3, бронювання № MH-77): 30.12.2026 – 02.01.2027.");
    expect(text).toContain("Заїзд з 14:00.");
    expect(text).toContain("Рахунок сплачено повністю.");
  });

  it("shows the balance after a partial payment", () => {
    const text = buildPaymentConfirmationText({ ...applied, amount: 1000, remaining: 2000, fullyPaid: false, bookingConfirmed: false }, null);
    expect(text).toMatch(/Залишок до сплати: 2\s000,00 грн\./);
  });
});

// ─── Ingestion against an in-memory database ─────────────────────────────────

function fakeDb(invoices: Array<{ id: number; invoice_number: string; amount: number; paid_amount: number; status: string; booking_id: number | null }>) {
  const state = {
    tx: [] as any[], events: new Set<string>(), payments: [] as any[], invoices, bookings: [] as any[],
  };
  const client = {
    async query(text: string, params: any[] = []) {
      const q = text.replace(/\s+/g, " ").trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(q) || q.startsWith("UPDATE bank_feed_sources")) return { rows: [] };
      if (q.startsWith("INSERT INTO bank_transactions")) {
        if (state.tx.some((t) => t.source_id === params[1] && t.external_id === params[2])) return { rows: [] };
        const row = { id: state.tx.length + 1, source_id: params[1], external_id: params[2], match_status: "needs_review" };
        state.tx.push(row);
        return { rows: [{ id: row.id }] };
      }
      if (q.startsWith("SELECT id FROM bank_transactions")) {
        return { rows: state.tx.filter((t) => t.source_id === params[0] && t.external_id === params[1]) };
      }
      if (q.startsWith("SELECT i.id, i.invoice_number")) {
        return { rows: state.invoices.filter((i) => ["pending", "overdue"].includes(i.status))
          .map((i) => ({ ...i, currency: "UAH", legal_entity_id: null, legal_entity_iban: null })) };
      }
      if (q.startsWith("SELECT * FROM invoices")) return { rows: state.invoices.filter((i) => i.id === params[0]) };
      if (q.startsWith("INSERT INTO payment_events")) {
        if (state.events.has(params[2])) return { rows: [] };
        state.events.add(params[2]);
        return { rows: [{ id: state.events.size }] };
      }
      if (q.startsWith("UPDATE invoices")) {
        const inv = state.invoices.find((i) => i.id === params[2])!;
        inv.paid_amount = Number(params[0]);
        if (params[1]) inv.status = "paid";
        return { rows: [] };
      }
      if (q.startsWith("INSERT INTO payments")) {
        state.payments.push({ invoice_id: params[2], amount: Number(params[4]) });
        return { rows: [{ id: state.payments.length }] };
      }
      if (q.startsWith("UPDATE bookings")) {
        state.bookings.push({ id: params[0], fullyPaid: params[2] });
        return { rows: [{ status: params[2] ? "confirmed" : "pending" }] };
      }
      if (q.startsWith("UPDATE bank_transactions")) {
        const row = state.tx.find((t) => t.id === params[0]);
        if (row && /match_status = 'matched'/.test(q)) row.match_status = "matched";
        else if (row && /match_status = \$2/.test(q)) row.match_status = params[1];
        else if (row && /'needs_review'/.test(q)) row.match_status = "needs_review";
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${q.slice(0, 80)}`);
    },
    release() {},
  };
  return { state, db: { connect: async () => client } };
}

const bankSource: BankSource = { id: 3, organizationId: 9, legalEntityId: null, accountIban: null, notifyGuest: true, isEnabled: true, secret: "x" };

describe("ingestBankEvent", () => {
  it("marks the invoice paid, confirms the booking and ignores a repeated event", async () => {
    const { state, db } = fakeDb([{ id: 42, invoice_number: "Р-2026-0042", amount: 3000, paid_amount: 0, status: "pending", booking_id: 5 }]);
    const first = await ingestBankEvent(bankSource, event(), db);
    expect(first).toMatchObject({ outcome: "matched", applied: { invoiceId: 42, fullyPaid: true, bookingConfirmed: true, remaining: 0 } });
    expect(state.invoices[0]).toMatchObject({ status: "paid", paid_amount: 3000 });
    expect(state.payments).toHaveLength(1);

    const again = await ingestBankEvent(bankSource, event(), db);
    expect(again.outcome).toBe("duplicate");
    expect(state.payments).toHaveLength(1);
    expect(state.invoices[0].paid_amount).toBe(3000);
  });

  it("keeps a partial payment open and leaves unclear transfers for review", async () => {
    const { state, db } = fakeDb([{ id: 42, invoice_number: "Р-2026-0042", amount: 3000, paid_amount: 0, status: "pending", booking_id: null }]);
    const partial = await ingestBankEvent(bankSource, event({ amount: 1000 }), db);
    expect(partial).toMatchObject({ outcome: "matched", applied: { fullyPaid: false, remaining: 2000 } });
    expect(state.invoices[0]).toMatchObject({ status: "pending", paid_amount: 1000 });

    const unclear = await ingestBankEvent(bankSource, event({ externalId: "tx-2", purpose: "за проживання" }), db);
    expect(unclear).toMatchObject({ outcome: "needs_review", reason: "no_reference" });
    expect(state.payments).toHaveLength(1);
  });
});
