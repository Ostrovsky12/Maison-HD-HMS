/**
 * Creates a "акт виконаних робіт" from an invoice.
 *
 * Shared by the manual button (POST /accounting/documents/from-invoice/:id)
 * and the optional automatic act on checkout. Guarantees:
 *  - one active (not cancelled) act per source invoice, enforced under an
 *    advisory lock and by a partial unique index;
 *  - the act keeps a link to its invoice (source_invoice_id/kind);
 *  - act date follows the service period (checkout), not "today";
 *  - VAT rate per line is carried over; "без ПДВ" stays "exempt", never "0%".
 */
import { actVatRateCode, sellerIsVatPayer } from "./vat-policy.js";
import { nextCounterValue, type Queryable } from "./document-numbering.js";

export type InvoiceSource = "booking_invoice" | "accounting_document";

export type ActFromInvoiceInput = {
  orgId: number;
  userId: number | null;
  invoiceId: number;
  invoiceSource?: InvoiceSource;
  vatMode?: "with_vat" | "no_vat";
  adjustedAmount?: unknown;
  subject?: string;
  counterpartyOverride?: { name?: string; edrpou?: string; address?: string; vatNumber?: string } | null;
  legalEntityIdOverride?: number | null;
  today?: Date;
};

export type ActFromInvoiceResult =
  | { ok: true; created: true; document: any; items: any[]; legalEntity: any; invoiceRef: any }
  | { ok: false; status: number; error: string; existingActId?: number; existingActNumber?: string };

type PoolLike = { connect: () => Promise<Queryable & { release: () => void }> };

const ACT_PREFIX = "А";

export async function nextActNumber(db: Queryable, orgId: number, year: number): Promise<string> {
  const n = await nextCounterValue(db, orgId, "act", year, async () => {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS cnt,
              COALESCE(MAX(NULLIF(regexp_replace(doc_number, '^.*-', ''), '')::int)
                FILTER (WHERE doc_number ~ ('^' || $3 || '-' || $2 || '-[0-9]+$')), 0) AS max_n
       FROM accounting_documents
       WHERE organization_id = $1 AND doc_type = 'act' AND EXTRACT(YEAR FROM doc_date) = $2::int`,
      [orgId, year, ACT_PREFIX],
    );
    return Math.max(Number(rows[0]?.cnt || 0), Number(rows[0]?.max_n || 0));
  });
  return `${ACT_PREFIX}-${year}-${String(n).padStart(4, "0")}`;
}

function parseItems(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/** pg rows → the camelCase shape Drizzle used to return (API compatibility). */
export function camelizeRow(row: any, dateColumns: string[] = []): any {
  if (!row) return row;
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    const key = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    out[key] = dateColumns.includes(k) && v instanceof Date
      ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`
      : v;
  }
  return out;
}

export async function findActiveActForInvoice(db: Queryable, orgId: number, source: InvoiceSource, invoiceId: number) {
  const { rows } = await db.query(
    `SELECT id, doc_number FROM accounting_documents
     WHERE organization_id = $1 AND doc_type = 'act' AND status <> 'cancelled'
       AND source_invoice_kind = $2 AND source_invoice_id = $3
     ORDER BY id LIMIT 1`,
    [orgId, source, invoiceId],
  );
  return rows[0] as { id: number; doc_number: string } | undefined;
}

export async function createActFromInvoice(pool: PoolLike, input: ActFromInvoiceInput): Promise<ActFromInvoiceResult> {
  const {
    orgId, userId, invoiceId, vatMode = "with_vat", adjustedAmount, subject,
    counterpartyOverride, legalEntityIdOverride,
  } = input;
  const invoiceSource: InvoiceSource = input.invoiceSource ?? "booking_invoice";
  const today = input.today ?? new Date();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialises concurrent "create act" clicks for the same invoice.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`act:${orgId}:${invoiceSource}:${invoiceId}`]);

    const invRow = invoiceSource === "accounting_document"
      ? await client.query(
          `SELECT d.id, d.organization_id, d.total_amount AS amount, d.vat_amount AS tax_amount,
                  COALESCE(d.subject, d.description) AS description, d.currency, d.legal_entity_id,
                  d.counterparty_id, d.counterparty_name, d.counterparty_edrpou,
                  cp.legal_address AS buyer_address, cp.vat_number AS buyer_vat_number,
                  d.booking_id, NULL::text AS invoice_type, NULL::jsonb AS invoice_items
           FROM accounting_documents d
           LEFT JOIN counterparties cp ON cp.id = d.counterparty_id AND cp.organization_id = d.organization_id
           WHERE d.id = $1 AND d.organization_id = $2 AND d.doc_type = 'invoice'
           LIMIT 1`,
          [invoiceId, orgId],
        )
      : await client.query(`SELECT i.* FROM invoices i WHERE i.id = $1 AND i.organization_id = $2 LIMIT 1`, [invoiceId, orgId]);

    if (!invRow.rows.length) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, error: "Рахунок не знайдено" };
    }
    const inv = invRow.rows[0];
    if (inv.status === "cancelled") {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, error: "Рахунок скасовано, акт сформувати не можна" };
    }

    const sourceTotal = parseFloat(inv.amount || "0");
    const requestedTotal = adjustedAmount === undefined || adjustedAmount === null || adjustedAmount === ""
      ? sourceTotal
      : parseFloat(String(adjustedAmount));
    if (!Number.isFinite(sourceTotal) || sourceTotal <= 0) {
      await client.query("ROLLBACK");
      return { ok: false, status: 400, error: "Сума акта має бути більшою за нуль" };
    }
    if (!Number.isFinite(requestedTotal) || Math.abs(requestedTotal - sourceTotal) > 0.009) {
      await client.query("ROLLBACK");
      return { ok: false, status: 400, error: "Сума акта повинна відповідати сумі рахунку. Для іншої суми створіть окремий рахунок." };
    }

    const existing = await findActiveActForInvoice(client, orgId, invoiceSource, invoiceId);
    if (existing) {
      await client.query("ROLLBACK");
      return {
        ok: false, status: 409,
        error: `До цього рахунку вже сформовано акт № ${existing.doc_number}`,
        existingActId: existing.id, existingActNumber: existing.doc_number,
      };
    }

    // Resolve the seller first: its VAT status decides the fallback rate.
    const resolvedLeId = legalEntityIdOverride || inv.legal_entity_id || null;
    let legalEntity: any = null;
    if (resolvedLeId) {
      const le = await client.query(`SELECT * FROM legal_entities WHERE id = $1 AND organization_id = $2 LIMIT 1`, [resolvedLeId, orgId]);
      if (!le.rows.length) {
        await client.query("ROLLBACK");
        return { ok: false, status: 403, error: "Юридична особа не знайдена" };
      }
      legalEntity = le.rows[0];
    }
    const sellerPaysVat = vatMode !== "no_vat" && (legalEntity ? sellerIsVatPayer(legalEntity) : true);
    const fallbackRate: "20" | "7" | "exempt" = !sellerPaysVat
      ? "exempt"
      : inv.invoice_type === "accommodation" ? "7" : "20";

    const sourceItems = invoiceSource === "accounting_document"
      ? (await client.query(
          `SELECT description, unit, quantity, unit_price, vat_rate, vat_amount, total_price
           FROM document_items WHERE document_id = $1 ORDER BY sort_order, id`,
          [invoiceId],
        )).rows
      : parseItems(inv.invoice_items);

    const normalizedItems = sourceItems.map((item: any, index: number) => {
      const quantity = parseFloat(item.quantity ?? item.qty ?? "1") || 1;
      const totalPrice = parseFloat(item.total_price ?? item.totalPrice ?? item.amount ?? "0") || 0;
      const unitPrice = parseFloat(item.unit_price ?? item.unitPrice ?? item.price ?? String(totalPrice / quantity)) || 0;
      const vatRate = sellerPaysVat ? actVatRateCode(item, fallbackRate) : "exempt";
      const numericVatRate = vatRate === "exempt" || vatRate === "0" ? 0 : parseFloat(vatRate);
      const explicitVat = parseFloat(item.vat_amount ?? item.vatAmount);
      const vatAmount = numericVatRate === 0
        ? 0
        : Number.isFinite(explicitVat) ? explicitVat : totalPrice - totalPrice / (1 + numericVatRate / 100);
      return {
        description: item.description || item.name || subject || inv.description || "Послуги з проживання",
        unit: item.unit || "послуга",
        quantity, unitPrice, vatRate, vatAmount, totalPrice, sortOrder: index,
      };
    }).filter((item: any) => item.totalPrice > 0);

    let subtotal: number, vatAmount: number, totalAmount: number;
    if (normalizedItems.length > 0) {
      totalAmount = normalizedItems.reduce((s: number, i: any) => s + i.totalPrice, 0);
      vatAmount = normalizedItems.reduce((s: number, i: any) => s + i.vatAmount, 0);
      subtotal = totalAmount - vatAmount;
      if (Math.abs(totalAmount - sourceTotal) > 0.02) {
        await client.query("ROLLBACK");
        return { ok: false, status: 400, error: "Сума позицій рахунку не відповідає загальній сумі. Виправте рахунок перед формуванням акта." };
      }
    } else if (fallbackRate === "exempt") {
      subtotal = sourceTotal; vatAmount = 0; totalAmount = sourceTotal;
    } else {
      const rate = Number(fallbackRate) / 100;
      subtotal = sourceTotal / (1 + rate); vatAmount = sourceTotal - subtotal; totalAmount = sourceTotal;
    }

    // Act date = end of the service period (checkout), capped at today.
    let docDate = isoDate(today);
    let deliveryDate: string | null = null;
    if (inv.booking_id) {
      const b = await client.query(`SELECT check_out FROM bookings WHERE id = $1 LIMIT 1`, [inv.booking_id]);
      const co = b.rows[0]?.check_out;
      if (co) {
        const checkout = typeof co === "string" ? co.slice(0, 10) : isoDate(new Date(co));
        deliveryDate = checkout;
        if (checkout < docDate) docDate = checkout;
      }
    }

    const docNumber = await nextActNumber(client, orgId, Number(docDate.slice(0, 4)));

    const cpName = counterpartyOverride?.name || inv.counterparty_name;
    const cpEdrpou = counterpartyOverride?.edrpou || inv.counterparty_edrpou;
    const cpAddress = counterpartyOverride?.address || inv.buyer_address;
    const cpVatNumber = counterpartyOverride?.vatNumber || inv.buyer_vat_number;
    let cpId: number | null = null;
    if (cpName) {
      const found = await client.query(
        `SELECT id FROM counterparties WHERE organization_id = $1 AND (name = $2 OR (edrpou IS NOT NULL AND edrpou = $3)) LIMIT 1`,
        [orgId, cpName, cpEdrpou || ""],
      );
      if (found.rows.length) {
        cpId = found.rows[0].id;
        await client.query(
          `UPDATE counterparties SET name = $1, edrpou = COALESCE($2, edrpou), vat_number = COALESCE($3, vat_number),
             legal_address = COALESCE($4, legal_address), updated_at = NOW()
           WHERE id = $5 AND organization_id = $6`,
          [cpName, cpEdrpou || null, cpVatNumber || null, cpAddress || null, cpId, orgId],
        );
      } else {
        const ins = await client.query(
          `INSERT INTO counterparties (organization_id, name, edrpou, vat_number, legal_address, is_vat_payer)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [orgId, cpName, cpEdrpou || null, cpVatNumber || null, cpAddress || null, Boolean(cpVatNumber)],
        );
        cpId = ins.rows[0].id;
      }
    }

    const docRes = await client.query(
      `INSERT INTO accounting_documents (
         organization_id, doc_type, status, doc_number, doc_date, delivery_date, legal_entity_id,
         counterparty_id, counterparty_name, counterparty_edrpou, subject, currency,
         subtotal, vat_amount, total_amount, booking_id, parent_doc_id,
         source_invoice_id, source_invoice_kind, created_by_id
       ) VALUES ($1, 'act', 'draft', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        orgId, docNumber, docDate, deliveryDate, resolvedLeId, cpId, cpName || null, cpEdrpou || null,
        subject || inv.description || "Послуги з проживання", inv.currency || "UAH",
        subtotal.toFixed(2), vatAmount.toFixed(2), totalAmount.toFixed(2), inv.booking_id || null,
        invoiceSource === "accounting_document" ? invoiceId : null,
        invoiceId, invoiceSource, userId,
      ],
    );
    const doc = docRes.rows[0];

    const rows = normalizedItems.length > 0
      ? normalizedItems
      : [{
          description: subject || inv.description || "Послуги з проживання", unit: "послуга", quantity: 1,
          unitPrice: subtotal, vatRate: fallbackRate, vatAmount, totalPrice: totalAmount, sortOrder: 0,
        }];
    for (const item of rows) {
      await client.query(
        `INSERT INTO document_items (document_id, sort_order, description, unit, quantity, unit_price, vat_rate, vat_amount, total_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [doc.id, item.sortOrder, item.description, item.unit, Number(item.quantity).toFixed(3),
          Number(item.unitPrice).toFixed(2), item.vatRate, Number(item.vatAmount).toFixed(2), Number(item.totalPrice).toFixed(2)],
      );
    }
    const items = (await client.query(`SELECT * FROM document_items WHERE document_id = $1 ORDER BY sort_order, id`, [doc.id])).rows;
    await client.query("COMMIT");
    return {
      ok: true, created: true,
      document: camelizeRow(doc, ["doc_date", "delivery_date", "due_date"]),
      items: items.map((i: any) => camelizeRow(i)),
      legalEntity: legalEntity ? camelizeRow(legalEntity) : null,
      invoiceRef: inv,
    };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    if (err?.code === "23505") {
      return { ok: false, status: 409, error: "До цього рахунку вже сформовано акт" };
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Org-level switches for automatic documents (all off by default). */
export const DOCUMENT_SETTINGS_SQL = `
CREATE TABLE IF NOT EXISTS org_document_settings (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  auto_act_on_checkout BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`;

export async function getDocumentSettings(db: Queryable, orgId: number): Promise<{ autoActOnCheckout: boolean }> {
  const { rows } = await db.query(`SELECT auto_act_on_checkout FROM org_document_settings WHERE organization_id = $1`, [orgId]);
  return { autoActOnCheckout: rows[0]?.auto_act_on_checkout === true };
}

/**
 * Checkout hook: if enabled, forms an act from the latest non-cancelled invoice
 * of the booking. Never throws; returns what happened for logging/UI.
 */
export async function autoActOnCheckout(pool: PoolLike & Queryable, orgId: number, bookingId: number, userId: number | null):
  Promise<{ status: "disabled" | "no_invoice" | "exists" | "created" | "failed"; actId?: number; error?: string }> {
  try {
    const settings = await getDocumentSettings(pool, orgId);
    if (!settings.autoActOnCheckout) return { status: "disabled" };
    const { rows } = await pool.query(
      `SELECT id FROM invoices WHERE organization_id = $1 AND booking_id = $2 AND status <> 'cancelled'
       ORDER BY id DESC LIMIT 1`,
      [orgId, bookingId],
    );
    if (!rows.length) return { status: "no_invoice" };
    const result = await createActFromInvoice(pool, { orgId, userId, invoiceId: rows[0].id, invoiceSource: "booking_invoice" });
    if (result.ok) return { status: "created", actId: result.document.id };
    if (result.status === 409) return { status: "exists", actId: result.existingActId };
    return { status: "failed", error: result.error };
  } catch (err: any) {
    return { status: "failed", error: err?.message || String(err) };
  }
}
