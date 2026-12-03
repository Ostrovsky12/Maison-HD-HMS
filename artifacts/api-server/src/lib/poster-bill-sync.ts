import type { BridgeConfig, BridgeState } from "./poster-order-bridge.js";

/** Read-only provider observation. Import only unambiguous, additive cashier edits.
 * Never charge, fiscalize, deduct stock or close a Poster receipt here.
 */
export function remoteBillSnapshot(remote: any, state: BridgeState, config: BridgeConfig) {
  if (!remote || Number(remote.transaction_id) !== state.remoteOrderId || Number(remote.spot_id) !== config.spotId
    || Number(remote.table_id) !== state.tableId || !Array.isArray(remote.products))
    throw new Error("Не підтверджено прив’язку рахунку Poster.");
  if (Number(remote.discount || 0) !== 0) throw new Error("Знижка Poster потребує звірки перед подальшими змінами.");
  const quantities: Record<string, number> = {}, prices: Record<string, number> = {};
  for (const row of remote.products) {
    const key = String(row.product_id), qty = Number(row.num), price = Number(row.product_price) / 100;
    if (!/^[1-9]\d*$/.test(key) || Number(row.modification_id || 0) !== 0
      || !Number.isInteger(qty) || qty <= 0 || qty > 100 || !Number.isFinite(price) || price < 0
      || (prices[key] !== undefined && Math.abs(prices[key] - price) > 0.005)
      || (state.prices?.[key] !== undefined && Math.abs(state.prices[key] - price) > 0.005))
      throw new Error("Непідтримувана зміна позицій або ціни в Poster. Потрібна звірка.");
    quantities[key] = (quantities[key] || 0) + qty;
    prices[key] = price;
  }
  for (const [key, old] of Object.entries(state.quantities || {}))
    if ((quantities[key] || 0) < old) throw new Error("На касі зменшено чи видалено передані позиції. Потрібна звірка.");
  return { quantities, prices };
}

export async function reconcilePosterBill(client: any, orgId: number, order: any, items: any[],
  state: BridgeState, config: BridgeConfig, remote: any): Promise<"same" | "changed" | "closed"> {
  const snapshot = remoteBillSnapshot(remote, state, config);
  const additions = Object.entries(snapshot.quantities).filter(([key, qty]) => qty > (state.quantities?.[key] || 0));
  const status = Number(remote.status);
  if (status !== 1 && status !== 2) throw new Error("Рахунок Poster видалено або він ще не прийнятий. Потрібна звірка.");
  if (status === 2) {
    // A closure with drafts or unimported edits must not silently discard them.
    const unreleased = items.some(item => item.status !== "cancelled" && !item.sent_at && !item.confirmed_at);
    const total = Object.entries(snapshot.quantities).reduce((sum, [id, qty]) =>
      sum + Math.round(snapshot.prices[id] * 100) * qty, 0);
    const paid = Number(remote.payed_sum);
    if (additions.length || unreleased || Number(remote.pay_type) === 0 || remote.reason && String(remote.reason) !== "0"
      || !Number.isFinite(paid) || total <= 0 || Math.abs(paid - total) > 1
      || Math.abs(Math.round(Number(order.total_amount) * 100) - total) > 1)
      throw new Error("Poster закрив рахунок: сума, неопрацьовані позиції або спосіб закриття потребують ручної звірки.");
    await client.query("BEGIN");
    try {
      // Lock the service point first, in the same order as guest additions.
      await client.query("SELECT id FROM fb_tables WHERE id=$1 AND organization_id=$2 FOR UPDATE", [order.table_id, orgId]);
      const closed = await client.query(`UPDATE fb_orders SET status='billed',paid_amount=$3,closed_at=now(),updated_at=now(),
        poster_sync=$4::jsonb WHERE id=$1 AND organization_id=$2 AND status NOT IN ('billed','cancelled')
        AND total_amount=$5 AND NOT EXISTS (SELECT 1 FROM fb_order_items i WHERE i.order_id=$1
          AND i.organization_id=$2 AND i.status<>'cancelled' AND i.sent_at IS NULL AND i.confirmed_at IS NULL)
        RETURNING id`, [order.id, orgId, (paid / 100).toFixed(2),
        JSON.stringify({ ...state, status: "closed_remote", lastSync: new Date().toISOString(),
          message: "Оплату й закриття підтверджено в Poster. Maison не проводив повторної оплати чи фіскалізації." }),
        order.total_amount]);
      if (!closed.rows.length) throw new Error("Рахунок змінився під час звірки оплати.");
      await client.query(`UPDATE fb_tables SET status='free',current_order_id=NULL
        WHERE id=$1 AND organization_id=$2 AND current_order_id=$3`, [order.table_id, orgId, order.id]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    return "closed";
  }
  if (Number(remote.payed_sum || 0) !== 0) throw new Error("У Poster зафіксована часткова оплата. Зміни призупинено.");
  if (!additions.length) return "same";
  if (state.kitchen && ["claimed", "review"].includes(state.kitchen.status))
    throw new Error("Спершу звірте попереднє відправлення бігунків.");
  const imports = [];
  for (const [productId, count] of additions) {
    const localIds = Object.entries(config.productMap).filter(([, id]) => String(id) === productId).map(([id]) => Number(id));
    if (localIds.length !== 1) throw new Error("Додану касиром страву не зіставлено однозначно з Maison.");
    const local = (await client.query("SELECT id,name FROM fb_items WHERE id=$1 AND organization_id=$2", [localIds[0], orgId])).rows[0];
    if (!local) throw new Error("Додану касиром страву не знайдено в меню закладу.");
    imports.push({ ...local, quantity: count - (state.quantities?.[productId] || 0), price: snapshot.prices[productId] });
  }
  await client.query("BEGIN");
  try {
    const locked = (await client.query("SELECT status FROM fb_orders WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [order.id, orgId])).rows[0];
    if (!locked || ["billed", "cancelled"].includes(locked.status)) throw new Error("Рахунок уже закритий.");
    for (const item of imports) await client.query(`INSERT INTO fb_order_items
      (organization_id,order_id,item_id,name,quantity,price,total_price,status,confirmed_at,sent_at,notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',now(),now(),'Додано на касі Poster')`,
    [orgId, order.id, item.id, item.name, item.quantity, item.price, (item.quantity * item.price).toFixed(2)]);
    const next = { ...state, quantities: snapshot.quantities, prices: snapshot.prices, lastSync: new Date().toISOString() };
    await client.query(`UPDATE fb_orders SET total_amount=(SELECT coalesce(sum(total_price::numeric),0)
      FROM fb_order_items WHERE order_id=$1 AND organization_id=$2 AND status<>'cancelled'),
      poster_sync=$3::jsonb,updated_at=now() WHERE id=$1 AND organization_id=$2`, [order.id, orgId, JSON.stringify(next)]);
    await client.query("COMMIT");
    Object.assign(state, next);
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  return "changed";
}
