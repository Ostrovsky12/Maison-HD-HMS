import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { bridgeAccount, bridgeCall, assertRemoteUnchanged } from "./poster-order-bridge.js";
import { readServicePointBill, ServicePointError } from "./fb-service-points.js";

export function posterQrUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const shortQr = url.hostname === "qr.ps.me" && !url.search
      && /^#[A-Za-z0-9_-]{6,128}$/.test(url.hash);
    if (url.protocol !== "https:" || url.username || url.password || url.port
      || !(url.hostname === "ps.me" || url.hostname.endsWith(".ps.me"))
      || (url.pathname === "/" && !shortQr)) return null;
    return url.href;
  } catch { return null; }
}

export async function posterPaymentReadiness(orgId: number, tableId: number, orderId: number | null, database: any = pool) {
  const { account, config } = await bridgeAccount(orgId, database);
  const url = posterQrUrl(config.qrPaymentLinks?.[String(tableId)]);
  if (!url) return { paymentProvider: "poster" as const, posterPaymentAvailable: false,
    message: "Посилання Poster QR цього місця ще не налаштоване. Розрахунок доступний на касі Poster." };
  const order = orderId && (await database.query("SELECT * FROM fb_orders WHERE id=$1 AND organization_id=$2",
    [orderId, orgId])).rows[0];
  const state = order?.poster_sync;
  const bound = !!(account?.apiKey && state?.accountBinding === createHash("sha256").update(account.apiKey).digest("hex"));
  const ready = !!(config.enabled && order && bound && state?.status === "synced" && !state.pending
    && state.remoteOrderId && state.tableId === config.tableMap[String(tableId)]
    && state.spotId === config.spotId && state.tabletId === config.tabletId
    && !["billed", "cancelled"].includes(order.status) && Number(order.paid_amount || 0) === 0);
  return { paymentProvider: "poster" as const, posterPaymentAvailable: ready,
    message: ready ? "Відкриється меню та оплата Poster QR. Перед оплатою перевірте місце, рахунок і суму."
      : "Рахунок ще не синхронізовано з Poster або він потребує перевірки на касі." };
}

export async function preparePosterPayment(slug: string, tableId: number, expectedOrderId: number, expectedTotal: number,
  database: any = pool, call = bridgeCall) {
  const bill = await readServicePointBill(slug, tableId, database);
  if (!bill.order || bill.order.id !== expectedOrderId
    || Math.abs(bill.order.totalAmount - expectedTotal) > 0.005 || !bill.payable)
    throw new ServicePointError(409, "Рахунок змінився або має непідтверджені позиції. Оновіть його перед оплатою.");
  const readiness = await posterPaymentReadiness(bill.orgId, tableId, expectedOrderId, database);
  if (!readiness.posterPaymentAvailable) throw new ServicePointError(409, readiness.message);
  const { account, config } = await bridgeAccount(bill.orgId, database);
  const order = (await database.query("SELECT * FROM fb_orders WHERE id=$1 AND organization_id=$2",
    [expectedOrderId, bill.orgId])).rows[0];
  const items = (await database.query("SELECT * FROM fb_order_items WHERE order_id=$1 AND organization_id=$2",
    [expectedOrderId, bill.orgId])).rows;
  if (!order || order.status === "billed" || order.status === "cancelled" || Number(order.paid_amount || 0) > 0
    || Math.abs(Number(order.total_amount) - expectedTotal) > 0.005
    || items.some((item: any) => item.status !== "cancelled" && !item.sent_at && !item.confirmed_at))
    throw new ServicePointError(409, "Є нові або невідправлені позиції. Зверніться до офіціанта.");
  const state = order.poster_sync;
  const remote = await call(account.apiKey, "dash.getTransaction", { transaction_id: state.remoteOrderId, include_products: "true" });
  assertRemoteUnchanged(Array.isArray(remote) ? remote[0] : null, state, config);
  const remoteOrder = remote[0];
  const total = Object.entries(state.quantities || {}).reduce((sum, [id, qty]) =>
    sum + Math.round(Number(state.prices?.[id]) * 100) * Number(qty), 0);
  if (Number(remoteOrder.payed_sum || 0) !== 0 || Math.abs(total - Math.round(expectedTotal * 100)) > 1)
    throw new ServicePointError(409, "Сума або стан оплати в Poster змінилися. Перевірте рахунок на касі.");
  const url = posterQrUrl(config.qrPaymentLinks?.[String(tableId)]);
  if (!url) throw new ServicePointError(409, "Посилання Poster QR не налаштоване.");
  // This is deliberately a table redirect, never a new payment attempt or a charge.
  return { url, message: readiness.message };
}
