/**
 * Money-changing operations on F&B bills and booking payments.
 * Each one runs in a single transaction holding a row lock, so a repeated or
 * parallel request sees the result of the first instead of applying twice.
 */
import { pool } from "@workspace/db";

interface Client {
  query: (text: string, values?: any[]) => Promise<{ rows: any[] }>;
  release: () => void;
}
export interface Database {
  connect: () => Promise<Client>;
}

export class SettlementError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const cents = (value: unknown) => Math.round(Number(value) * 100);
const money = (value: number) => (value / 100).toFixed(2);
const TOLERANCE = 1; // one kopeck of client-side percentage rounding

async function transaction<T>(database: Database, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function lockOrder(client: Client, orgId: number, orderId: number) {
  const { rows } = await client.query(
    "SELECT * FROM fb_orders WHERE id = $1 AND organization_id = $2 FOR UPDATE",
    [orderId, orgId],
  );
  if (!rows.length) throw new SettlementError(404, "Замовлення не знайдено.");
  return rows[0];
}

function assertOpen(order: any) {
  if (order.status === "billed") throw new SettlementError(409, "Рахунок уже оплачено.");
  if (order.status === "cancelled") throw new SettlementError(409, "Рахунок скасовано.");
}

export interface PaymentRequest {
  paymentMethod?: string;
  paidAmount?: number | string;
  discountAmount?: number | string;
  tipAmount?: number | string;
  payments?: Array<{ method: string; amount: number | string }>;
}

/** Validates what the cashier sent against the bill. Amounts are in kopecks. */
export function resolvePayment(totalAmount: unknown, body: PaymentRequest) {
  const total = cents(totalAmount);
  const discount = cents(body.discountAmount ?? 0);
  const tip = cents(body.tipAmount ?? 0);
  if (![total, discount, tip].every(Number.isFinite) || discount < 0 || tip < 0 || discount > total + TOLERANCE) {
    throw new SettlementError(400, "Перевірте суму знижки та чайових.");
  }
  const due = Math.max(0, total - discount) + tip;
  const raw = Array.isArray(body.payments) && body.payments.length
    ? body.payments
    : [{ method: body.paymentMethod ?? "cash", amount: body.paidAmount ?? due / 100 }];
  const parts = raw.map((p) => ({ method: String(p?.method ?? ""), amount: cents(p?.amount) }));
  if (parts.some((p) => !p.method || !Number.isFinite(p.amount) || p.amount < 0)) {
    throw new SettlementError(400, "Перевірте спосіб і суму оплати.");
  }
  const tenderedCash = parts.filter((p) => p.method === "cash").reduce((s, p) => s + p.amount, 0);
  const nonCash = parts.filter((p) => p.method !== "cash").reduce((s, p) => s + p.amount, 0);
  if (tenderedCash + nonCash < due - TOLERANCE) {
    throw new SettlementError(409, `Сума оплати менша за рахунок (${money(due)} грн). Оновіть рахунок.`);
  }
  if (nonCash > due + TOLERANCE) {
    throw new SettlementError(409, `Безготівкова сума більша за рахунок (${money(due)} грн). Оновіть рахунок.`);
  }
  // Only the money that stays in the drawer counts; the rest goes back as change.
  const cash = tenderedCash > 0 ? Math.max(0, due - nonCash) : 0;
  const applied = [
    ...(cash > 0 ? [{ method: "cash", amount: cash }] : []),
    ...parts.filter((p) => p.method !== "cash" && p.amount > 0),
  ];
  const method = applied.length > 1 ? "mixed" : applied[0]?.method ?? parts[0].method;
  return { due, tip, discount, cash, change: tenderedCash - cash, method, applied };
}

export async function settleOrder(
  orgId: number,
  orderId: number,
  body: PaymentRequest & {
    tipPct?: number | string;
    legalEntityId?: number | null;
    discountLabel?: string | null;
    notes?: string | null;
  },
  database: Database = pool as unknown as Database,
) {
  return transaction(database, async (client) => {
    const order = await lockOrder(client, orgId, orderId);
    assertOpen(order);
    const payment = resolvePayment(order.total_amount, body);

    // Receipt numbers are counted per organization, so serialize the count.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`fb-receipt:${orgId}`]);
    const count = await client.query(
      "SELECT COUNT(*)::int AS cnt FROM fb_orders WHERE organization_id = $1 AND receipt_number IS NOT NULL",
      [orgId],
    );
    const receiptNumber = `R-${orgId}-${String((count.rows[0]?.cnt || 0) + 1).padStart(5, "0")}`;

    const excise = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN fi.is_alcohol AND fi.volume_l IS NOT NULL AND er.rate_per_liter IS NOT NULL
                THEN ROUND(fi.volume_l * er.rate_per_liter, 4) * oi.quantity ELSE 0 END), 0) AS total
         FROM fb_order_items oi
         LEFT JOIN fb_items fi ON fi.id = oi.item_id
         LEFT JOIN fb_excise_rates er ON er.group_key = fi.excise_group
        WHERE oi.order_id = $1`,
      [orderId],
    );

    const updated = await client.query(
      `UPDATE fb_orders SET
         status = 'billed', paid_amount = $1, payment_method = $2,
         discount_amount = $3, receipt_number = $4, closed_at = NOW(),
         tip_amount = $5, tip_pct = $6,
         legal_entity_id = COALESCE($7, legal_entity_id),
         notes = COALESCE($8, notes),
         discount_label = COALESCE($9, discount_label),
         excise_total = $10,
         payment_details = COALESCE($11::jsonb, payment_details),
         updated_at = NOW()
       WHERE id = $12 AND organization_id = $13 RETURNING *`,
      [
        money(payment.due), payment.method, money(payment.discount), receiptNumber,
        money(payment.tip), body.tipPct || 0, body.legalEntityId || null, body.notes || null,
        body.discountLabel || null, Math.round(Number(excise.rows[0]?.total || 0) * 100) / 100,
        payment.method === "mixed"
          ? JSON.stringify(payment.applied.map((p) => ({ method: p.method, amount: p.amount / 100 })))
          : null,
        orderId, orgId,
      ],
    );

    await client.query(
      `UPDATE fb_tables SET status = 'free', current_order_id = NULL
        WHERE current_order_id = $1 AND organization_id = $2`,
      [orderId, orgId],
    );

    if (payment.cash > 0) {
      // Exactly one open shift receives the cash, even if several are open.
      await client.query(
        `UPDATE cashbox_sessions SET cash_in = cash_in + $1, expected_balance = expected_balance + $1
          WHERE id = (SELECT id FROM cashbox_sessions
                       WHERE organization_id = $2 AND status = 'open'
                         AND ($3::int IS NULL OR legal_entity_id = $3)
                       ORDER BY (legal_entity_id IS NOT DISTINCT FROM $4) DESC, opened_at DESC LIMIT 1)`,
        [money(payment.cash), orgId, body.legalEntityId || null, updated.rows[0]?.legal_entity_id ?? null],
      );
    }
    return { order: updated.rows[0], receiptNumber, payment };
  });
}

/** One full refund per paid bill; the cash part leaves the open drawer. */
export async function refundOrder(
  orgId: number,
  orderId: number,
  reason: string,
  database: Database = pool as unknown as Database,
) {
  return transaction(database, async (client) => {
    const order = await lockOrder(client, orgId, orderId);
    if (order.status !== "billed") throw new SettlementError(409, "Повернути можна лише оплачений рахунок.");
    const returnNumber = `RET-${order.receipt_number || orderId}`;
    const existing = await client.query(
      "SELECT 1 FROM fb_orders WHERE organization_id = $1 AND receipt_number = $2",
      [orgId, returnNumber],
    );
    if (existing.rows.length || String(order.notes || "").includes("[ПОВЕРНЕНО]")) {
      throw new SettlementError(409, "Повернення за цим рахунком уже оформлено.");
    }

    // paid_amount of older bills could include change, so recompute what was due.
    const due = Math.max(0, cents(order.total_amount) - cents(order.discount_amount || 0)) + cents(order.tip_amount || 0);
    const details = Array.isArray(order.payment_details) ? order.payment_details : [];
    const nonCash = details
      .filter((p: any) => p.method !== "cash")
      .reduce((s: number, p: any) => s + cents(p.amount), 0);
    const cash = order.payment_method === "cash" ? due
      : order.payment_method === "mixed" ? Math.max(0, due - nonCash)
      : 0;

    if (cash > 0) {
      const session = await client.query(
        `SELECT id FROM cashbox_sessions
          WHERE organization_id = $1 AND status = 'open'
            AND (legal_entity_id IS NOT DISTINCT FROM $2 OR legal_entity_id IS NULL)
          ORDER BY (legal_entity_id IS NOT DISTINCT FROM $2) DESC, opened_at DESC
          LIMIT 1 FOR UPDATE`,
        [orgId, order.legal_entity_id ?? null],
      );
      if (!session.rows.length) {
        throw new SettlementError(409, "Відкрийте касову зміну, щоб повернути готівку.");
      }
      await client.query(
        "UPDATE cashbox_sessions SET cash_out = cash_out + $1, expected_balance = expected_balance - $1 WHERE id = $2",
        [money(cash), session.rows[0].id],
      );
    }

    const created = await client.query(
      `INSERT INTO fb_orders
         (organization_id, order_type, guest_name, status, total_amount, paid_amount,
          payment_method, receipt_number, notes, closed_at, opened_at,
          discount_amount, tip_amount, guest_count, outlet_id, legal_entity_id, payment_details)
       VALUES ($1,$2,$3,'cancelled',$4,$5,$6,$7,$8,NOW(),NOW(),$9,$10,0,$11,$12,$13::jsonb) RETURNING id, receipt_number`,
      [
        orgId, order.order_type, order.guest_name, money(-cents(order.total_amount)), money(-due),
        order.payment_method, returnNumber,
        `ПОВЕРНЕННЯ. Причина: ${reason || "не вказана"}. Оригінал: ${order.receipt_number || orderId}`,
        money(-cents(order.discount_amount || 0)), money(-cents(order.tip_amount || 0)),
        order.outlet_id ?? null, order.legal_entity_id ?? null,
        // Older mixed records may include change in the cash part, so store the net parts.
        order.payment_method === "mixed"
          ? JSON.stringify([
              { method: "cash", amount: -cash / 100 },
              ...details.filter((p: any) => p.method !== "cash").map((p: any) => ({ method: p.method, amount: -Number(p.amount) })),
            ])
          : null,
      ],
    );
    await client.query(
      "UPDATE fb_orders SET notes = CONCAT(COALESCE(notes,''), ' [ПОВЕРНЕНО]'), updated_at = NOW() WHERE id = $1",
      [orderId],
    );
    return {
      returnOrder: created.rows[0],
      cashReturned: cash / 100,
      fiscalReceiptNeedsReturn: order.fiscal_status === "done",
    };
  });
}

async function recalculate(client: Client, orderId: number) {
  await client.query(
    `UPDATE fb_orders SET total_amount = (
       SELECT COALESCE(SUM(total_price), 0) FROM fb_order_items WHERE order_id = $1 AND status != 'cancelled'
     ), updated_at = NOW() WHERE id = $1`,
    [orderId],
  );
}

export async function splitOrder(
  orgId: number,
  orderId: number,
  itemIds: number[],
  database: Database = pool as unknown as Database,
) {
  const ids = [...new Set(itemIds.map(Number))];
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new SettlementError(400, "Оберіть страви для окремого рахунку.");
  }
  return transaction(database, async (client) => {
    const order = await lockOrder(client, orgId, orderId);
    assertOpen(order);
    const created = await client.query(
      `INSERT INTO fb_orders (organization_id, order_type, guest_name, guest_count, status, notes, parent_order_id)
       VALUES ($1,$2,$3,$4,'open',$5,$6) RETURNING id`,
      [orgId, order.order_type, order.guest_name, order.guest_count, order.notes, orderId],
    );
    const newOrderId = Number(created.rows[0].id);
    const moved = await client.query(
      `UPDATE fb_order_items SET order_id = $1
        WHERE id = ANY($2::int[]) AND order_id = $3 AND organization_id = $4 RETURNING id`,
      [newOrderId, ids, orderId, orgId],
    );
    if (moved.rows.length !== ids.length) {
      throw new SettlementError(409, "Рахунок змінився. Оновіть його та повторіть поділ.");
    }
    await recalculate(client, orderId);
    await recalculate(client, newOrderId);
    return { newOrderId };
  });
}

export async function mergeOrders(
  orgId: number,
  targetId: number,
  sourceId: number,
  database: Database = pool as unknown as Database,
) {
  if (targetId === sourceId) throw new SettlementError(400, "Не можна об’єднати рахунок із самим собою.");
  return transaction(database, async (client) => {
    // Lock in id order so two opposite merges cannot deadlock.
    for (const id of [targetId, sourceId].sort((a, b) => a - b)) {
      assertOpen(await lockOrder(client, orgId, id));
    }
    await client.query(
      `UPDATE fb_order_items SET order_id = $1
        WHERE order_id = $2 AND organization_id = $3 AND status != 'cancelled'`,
      [targetId, sourceId, orgId],
    );
    await client.query("UPDATE fb_orders SET status = 'cancelled', updated_at = NOW() WHERE id = $1", [sourceId]);
    await client.query(
      "UPDATE fb_tables SET status = 'free', current_order_id = NULL WHERE current_order_id = $1 AND organization_id = $2",
      [sourceId, orgId],
    );
    await recalculate(client, targetId);
  });
}

/** Adds a payment and updates the booking balance together. */
export async function recordBookingPayment(
  bookingId: number,
  amount: number,
  method: string,
  notes: string | null,
  database: Database = pool as unknown as Database,
) {
  return transaction(database, async (client) => {
    const booking = await client.query(
      "SELECT paid_amount, total_amount FROM bookings WHERE id = $1 FOR UPDATE",
      [bookingId],
    );
    if (!booking.rows.length) throw new SettlementError(404, "Бронювання не знайдено.");
    const payment = await client.query(
      `INSERT INTO payments (booking_id, amount, method, status, notes)
       VALUES ($1,$2,$3,'completed',$4)
       RETURNING id, booking_id AS "bookingId", amount, method, status, notes, created_at AS "createdAt"`,
      [bookingId, money(cents(amount)), method, notes],
    );
    const paid = cents(booking.rows[0].paid_amount || 0) + cents(amount);
    const status = paid >= cents(booking.rows[0].total_amount) ? "paid" : paid > 0 ? "partial" : "unpaid";
    await client.query(
      "UPDATE bookings SET paid_amount = $1, payment_status = $2, updated_at = NOW() WHERE id = $3",
      [money(paid), status, bookingId],
    );
    return payment.rows[0];
  });
}
