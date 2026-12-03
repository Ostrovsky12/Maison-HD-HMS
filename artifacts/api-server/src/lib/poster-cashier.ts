import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { authenticatePos, PosterPosError, type PosContext } from "./poster-pos-notifications.js";
import { bridgeAccount, dispatchPosterOrder } from "./poster-order-bridge.js";
import { awaitsWaiterConfirmation } from "./fb-guest-confirmation.js";

export function guestSnapshot(order: any, items: any[]) {
  const pending = items.filter(item => awaitsWaiterConfirmation(order, item))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const reviewed = pending.map(item => ({ id: Number(item.id), name: String(item.name), quantity: Number(item.quantity),
      price: Number(item.price), notes: item.notes || null }));
  const revision = createHash("sha256").update(JSON.stringify([order.id, order.table_id, reviewed,
    pending.map(item => [item.item_id, item.modifiers, item.status])])).digest("hex");
  return { orderId: Number(order.id), point: String(order.table_number || order.table_id),
    revision, items: reviewed };
}

async function cashierSession(context: PosContext, token: string, database: any) {
  const session = await authenticatePos(context, token, false, database);
  const { account, config } = await bridgeAccount(session.orgId, database);
  if (!config.enabled || !config.activatedAt) throw new PosterPosError(409, "Обмін замовленнями Poster вимкнено.");
  if (account.accountId !== context.account || config.spotId !== context.spotId || config.tabletId !== context.tabletId)
    throw new PosterPosError(403, "Ця каса не призначена для прийняття замовлень.");
  return { ...session, bridge: config };
}

export async function pollGuestOrders(context: PosContext, token: string, database: any = pool) {
  // Authenticate even when order transfer is disabled.
  const auth = await authenticatePos(context, token, false, database);
  const { account, config } = await bridgeAccount(auth.orgId, database);
  if (!config.enabled || !config.activatedAt) return { enabled: false, orders: [] };
  if (account.accountId !== context.account || config.spotId !== context.spotId || config.tabletId !== context.tabletId)
    throw new PosterPosError(403, "Ця каса не призначена для прийняття замовлень.");
  const orders = (await database.query(`SELECT o.*,t.number AS table_number FROM fb_orders o
    JOIN fb_tables t ON t.id=o.table_id AND t.organization_id=o.organization_id
    WHERE o.organization_id=$1 AND o.opened_at >= $2::timestamptz
    AND o.status NOT IN ('billed','cancelled') AND coalesce(o.paid_amount,0)=0
    AND EXISTS (SELECT 1 FROM fb_order_items i WHERE i.order_id=o.id AND i.organization_id=o.organization_id
      AND i.status<>'cancelled' AND i.confirmed_at IS NULL AND (i.requires_confirmation OR o.status='new_guest'))
    ORDER BY o.opened_at LIMIT 30`, [auth.orgId, config.activatedAt])).rows;
  const snapshots = [];
  for (const order of orders) {
    if (!config.tableMap[String(order.table_id)]) continue;
    const items = (await database.query("SELECT * FROM fb_order_items WHERE order_id=$1 AND organization_id=$2 ORDER BY id",
      [order.id, auth.orgId])).rows;
    const snapshot = guestSnapshot(order, items);
    if (snapshot.items.length && snapshot.items.length <= 100) snapshots.push(snapshot);
  }
  return { enabled: true, orders: snapshots };
}

type Acceptance = { orderId: number; revision: string; itemIds: number[] };
export async function acceptGuestOrder(context: PosContext, token: string, input: Acceptance, database: any = pool,
  dispatch = dispatchPosterOrder) {
  const client = await database.connect();
  let orgId: number;
  let count = 0;
  try {
    await client.query("BEGIN");
    const session = await cashierSession(context, token, client);
    orgId = session.orgId;
    await client.query("SELECT pg_advisory_xact_lock($1::int,$2::int)", [orgId, input.orderId]);
    // Revalidate revocation/config after waiting for the same lock as dispatch.
    const current = await cashierSession(context, token, client);
    if (JSON.stringify(current.bridge) !== JSON.stringify(session.bridge))
      throw new PosterPosError(409, "Налаштування обміну змінилися. Оновіть список.");
    const order = (await client.query("SELECT * FROM fb_orders WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [input.orderId, orgId])).rows[0];
    if (!order || ["billed", "cancelled"].includes(order.status) || Number(order.paid_amount || 0) > 0
      || Date.parse(order.opened_at) < Date.parse(session.bridge.activatedAt!)
      || !session.bridge.tableMap[String(order.table_id)] || order.poster_sync?.pending
      || ["blocked", "review", "closed_remote"].includes(order.poster_sync?.status))
      throw new PosterPosError(409, "Рахунок недоступний або потребує звірки. Оновіть список.");
    const items = (await client.query(`SELECT * FROM fb_order_items
      WHERE order_id=$1 AND organization_id=$2 ORDER BY id FOR UPDATE`, [order.id, orgId])).rows;
    const snapshot = guestSnapshot(order, items);
    const selected = [...input.itemIds].sort((a, b) => a - b);
    if (!snapshot.items.length || input.revision !== snapshot.revision
      || JSON.stringify(selected) !== JSON.stringify(snapshot.items.map(item => item.id)))
      throw new PosterPosError(409, "Склад QR-замовлення змінився. Перевірте оновлений список перед підтвердженням.");
    const approved = await client.query(`UPDATE fb_order_items SET requires_confirmation=true,confirmed_at=now()
      WHERE order_id=$1 AND organization_id=$2 AND id=ANY($3::int[]) AND confirmed_at IS NULL RETURNING id`,
    [order.id, orgId, selected]);
    count = approved.rows.length;
    await client.query(`UPDATE fb_orders SET status=CASE WHEN status='new_guest' THEN 'open' ELSE status END,
      poster_sync=coalesce(poster_sync,'{}'::jsonb) || jsonb_build_object('cashierAcceptance',$3::jsonb),
      updated_at=now() WHERE id=$1 AND organization_id=$2`,
    [order.id, orgId, JSON.stringify({ revision: input.revision, itemIds: selected, account: context.account,
      tabletId: context.tabletId, acceptedAt: new Date().toISOString() })]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
  const state = await dispatch(orgId!, input.orderId);
  return { releasedCount: count, posterManaged: true, message: state.message || "Підтверджено на касі. Перевірте стан передавання." };
}
