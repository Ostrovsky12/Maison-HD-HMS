/**
 * Saves the invoice built in the booking "Рахунок" dialog.
 *
 * Rules:
 *  - an invoice that is paid (fully or partly) or already has an act is
 *    locked: it is never overwritten and its status is never reset;
 *  - re-saving an unlocked invoice updates it in place and keeps its number
 *    and status;
 *  - "asNew" (or no invoice yet) creates a new invoice with a sequential
 *    number Р-YYYY-NNNN, so one booking can have several invoices
 *    (prepayment, final settlement).
 */
import { calculateInvoiceTotals } from "./invoice-totals.js";
import { nextInvoiceNumber, type Queryable } from "./document-numbering.js";

type PoolLike = Queryable & { connect: () => Promise<Queryable & { release: () => void }> };

export type InvoiceLockReason = "paid" | "partially_paid" | "has_act" | "cancelled";

export function invoiceLockReason(inv: { status?: string | null; paid_amount?: unknown; paidAmount?: unknown }, hasAct: boolean): InvoiceLockReason | null {
  if (inv.status === "cancelled") return "cancelled";
  if (inv.status === "paid") return "paid";
  if (Number(inv.paid_amount ?? inv.paidAmount ?? 0) > 0) return "partially_paid";
  if (hasAct) return "has_act";
  return null;
}

export const LOCK_MESSAGES: Record<InvoiceLockReason, string> = {
  paid: "Рахунок оплачено, змінювати його не можна. Щоб виставити ще одну суму, створіть новий рахунок.",
  partially_paid: "За рахунком уже є оплата, змінювати його не можна. Створіть новий рахунок на доплату.",
  has_act: "До рахунку вже сформовано акт, змінювати його не можна. Створіть новий рахунок.",
  cancelled: "Рахунок скасовано. Створіть новий рахунок.",
};

export async function invoiceHasAct(db: Queryable, orgId: number, invoiceId: number): Promise<boolean> {
  try {
    const { rows } = await db.query(
      `SELECT 1 FROM accounting_documents
       WHERE organization_id = $1 AND doc_type = 'act' AND status <> 'cancelled'
         AND source_invoice_kind = 'booking_invoice' AND source_invoice_id = $2 LIMIT 1`,
      [orgId, invoiceId],
    );
    return rows.length > 0;
  } catch {
    return false; // column not migrated yet: no link known
  }
}

export type SaveBookingInvoiceInput = {
  orgId: number;
  userId: number | null;
  bookingId: number;
  body: any;
};

export type SaveBookingInvoiceResult =
  | { ok: true; created: boolean; invoice: { id: number; invoiceNumber: string; status: string } }
  | { ok: false; status: number; error: string; code?: string; lockedInvoiceId?: number };

export async function saveBookingInvoice(pool: PoolLike, input: SaveBookingInvoiceInput): Promise<SaveBookingInvoiceResult> {
  const { orgId, userId, bookingId, body } = input;
  const { invoiceId, asNew, dueDate, legalEntityId, buyer, items, seller, note, notes } = body || {};

  let lineTotals;
  try {
    lineTotals = calculateInvoiceTotals(items);
  } catch (error: any) {
    return { ok: false, status: 400, error: error.message };
  }

  if (legalEntityId) {
    const le = await pool.query(`SELECT id FROM legal_entities WHERE id = $1 AND organization_id = $2 LIMIT 1`, [legalEntityId, orgId]);
    if (!le.rows.length) return { ok: false, status: 403, error: "Юридична особа не належить вашій організації" };
  }

  const values = {
    legalEntityId: legalEntityId || null,
    counterpartyName: buyer?.name || null,
    counterpartyEdrpou: buyer?.taxCode || null,
    buyerAddress: buyer?.address || null,
    buyerVatNumber: buyer?.vatNumber || null,
    items: JSON.stringify(lineTotals.items),
    seller: seller ? JSON.stringify(seller) : null,
    amount: lineTotals.total.toFixed(2),
    taxAmount: lineTotals.taxAmount.toFixed(2),
    dueDate: dueDate ? new Date(dueDate) : null,
    notes: (note ?? notes) || null,
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`booking-invoice:${orgId}:${bookingId}`]);

    let target: any = null;
    if (!asNew) {
      const found = invoiceId
        ? await client.query(
            `SELECT id, invoice_number, status, paid_amount FROM invoices
             WHERE id = $1 AND organization_id = $2 AND booking_id = $3 FOR UPDATE`,
            [invoiceId, orgId, bookingId],
          )
        : await client.query(
            `SELECT id, invoice_number, status, paid_amount FROM invoices
             WHERE organization_id = $1 AND booking_id = $2 AND status <> 'cancelled'
             ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [orgId, bookingId],
          );
      if (invoiceId && !found.rows.length) {
        await client.query("ROLLBACK");
        return { ok: false, status: 404, error: "Рахунок не знайдено" };
      }
      target = found.rows[0] || null;
      if (target) {
        const reason = invoiceLockReason(target, await invoiceHasAct(client, orgId, target.id));
        if (reason) {
          await client.query("ROLLBACK");
          return { ok: false, status: 409, code: "INVOICE_LOCKED", error: LOCK_MESSAGES[reason], lockedInvoiceId: target.id };
        }
      }
    }

    let row: any;
    if (target) {
      const upd = await client.query(
        `UPDATE invoices SET legal_entity_id = $3, counterparty_name = $4, counterparty_edrpou = $5,
           buyer_address = $6, buyer_vat_number = $7, invoice_items = $8::jsonb, seller_snapshot = $9::jsonb,
           amount = $10, tax_amount = $11, due_date = $12, notes = $13, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2
         RETURNING id, invoice_number, status`,
        [target.id, orgId, values.legalEntityId, values.counterpartyName, values.counterpartyEdrpou,
          values.buyerAddress, values.buyerVatNumber, values.items, values.seller,
          values.amount, values.taxAmount, values.dueDate, values.notes],
      );
      row = upd.rows[0];
    } else {
      const number = await nextInvoiceNumber(client, orgId);
      const ins = await client.query(
        `INSERT INTO invoices (organization_id, invoice_number, booking_id, invoice_type, status, amount, tax_amount,
           paid_amount, currency, legal_entity_id, counterparty_name, counterparty_edrpou, buyer_address,
           buyer_vat_number, invoice_items, seller_snapshot, due_date, created_by_id, notes)
         VALUES ($1, $2, $3, 'accommodation', 'pending', $4, $5, 0, 'UAH', $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15)
         RETURNING id, invoice_number, status`,
        [orgId, number, bookingId, values.amount, values.taxAmount, values.legalEntityId, values.counterpartyName,
          values.counterpartyEdrpou, values.buyerAddress, values.buyerVatNumber, values.items, values.seller,
          values.dueDate, userId, values.notes],
      );
      row = ins.rows[0];
    }
    await client.query("COMMIT");
    return { ok: true, created: !target, invoice: { id: row.id, invoiceNumber: row.invoice_number, status: row.status } };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
