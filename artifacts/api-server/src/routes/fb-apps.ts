import { Router } from "express";
import { requireAuth } from "../lib/auth.js";
import { pool } from "@workspace/db";
import { ensureKitchenSchema, getCostingSettings, refreshAutoStopList, releaseExpiredStops } from "../lib/kitchen.js";
import { broadcastToOrganization } from "../lib/ws-broadcaster.js";

const router = Router();
router.use(requireAuth);
const org = (req: any): number => req.user?.organizationId ?? req.user?.organization_id;

async function ensureAppsTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fb_delivery_bot_settings (
      id SERIAL PRIMARY KEY,
      organization_id INT NOT NULL UNIQUE,
      bot_token TEXT,
      delivery_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      pickup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      dine_in_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      language VARCHAR(10) NOT NULL DEFAULT 'uk',
      contacts_html TEXT,
      pay_online BOOLEAN NOT NULL DEFAULT FALSE,
      pay_cash BOOLEAN NOT NULL DEFAULT TRUE,
      pay_card_on_delivery BOOLEAN NOT NULL DEFAULT TRUE,
      active_category_ids JSONB DEFAULT '[]',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
}

// ═══════════════════════════════════════════════════════════════════════════
// STOP LIST
// ═══════════════════════════════════════════════════════════════════════════

router.use((_req, _res, next) => { ensureKitchenSchema(pool).then(() => next(), () => next()); });

router.get("/stop-list", async (req, res) => {
  try {
    await releaseExpiredStops(pool, org(req));
    const { rows } = await pool.query(
      `SELECT i.id, i.name, i.price, c.name AS category_name, i.stop_reason, i.stop_source, i.stopped_at, i.stop_until,
              i.portions_left, u.name AS stopped_by_name
       FROM fb_items i
       LEFT JOIN fb_categories c ON c.id = i.category_id
       LEFT JOIN users u ON u.id = i.stopped_by
       WHERE i.organization_id = $1 AND i.is_stop_list = TRUE
       ORDER BY c.name, i.name`,
      [org(req)]
    );
    const { rows: limited } = await pool.query(
      `SELECT i.id, i.name, i.portions_left FROM fb_items i
        WHERE i.organization_id = $1 AND i.portions_left IS NOT NULL AND i.is_stop_list = FALSE ORDER BY i.name`, [org(req)]);
    const settings = await getCostingSettings(pool, org(req));
    res.json({ items: rows, limited, auto_stop_list: settings.auto_stop_list });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/**
 * Stop or release an item. Optional: reason, until (ISO time — auto release,
 * e.g. end of the day), portions (sell N more, then stop automatically).
 */
router.post("/stop-list/toggle", async (req, res) => {
  try {
    const { item_id, in_stop_list, reason, until, portions } = req.body;
    if (!item_id) return res.status(400).json({ error: "item_id required" });
    const untilDate = until ? new Date(until) : null;
    if (untilDate && (Number.isNaN(untilDate.getTime()) || untilDate <= new Date())) {
      return res.status(400).json({ error: "Час автоматичного зняття має бути в майбутньому" });
    }
    const portionsVal = portions === undefined || portions === null || portions === "" ? null : Number(portions);
    if (portionsVal !== null && (!Number.isInteger(portionsVal) || portionsVal < 0 || portionsVal > 10000)) {
      return res.status(400).json({ error: "Кількість порцій — ціле число" });
    }
    const uidVal = (req as any).user?.userId ?? (req as any).user?.id ?? null;
    const { rowCount } = in_stop_list
      ? await pool.query(
          `UPDATE fb_items SET is_stop_list = TRUE, stop_reason = $1, stop_source = 'manual', stopped_at = NOW(), stopped_by = $2,
                  stop_until = $3, portions_left = NULL
            WHERE id = $4 AND organization_id = $5`,
          [reason ? String(reason).slice(0, 200) : null, uidVal, untilDate, item_id, org(req)])
      : await pool.query(
          `UPDATE fb_items SET is_stop_list = FALSE, stop_reason = NULL, stop_source = NULL, stopped_at = NULL, stopped_by = NULL,
                  stop_until = NULL, portions_left = $1
            WHERE id = $2 AND organization_id = $3`,
          [portionsVal, item_id, org(req)]);
    if (!rowCount) return res.status(404).json({ error: "Позицію не знайдено" });
    broadcastToOrganization(org(req), { type: "fb_stop_list", item_id, in_stop_list: !!in_stop_list });
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Limit an item to N portions without stopping it (null removes the limit). */
router.post("/stop-list/limit", async (req, res) => {
  try {
    const { item_id, portions } = req.body;
    const n = portions === null || portions === "" || portions === undefined ? null : Number(portions);
    if (!item_id || (n !== null && (!Number.isInteger(n) || n < 0 || n > 10000))) return res.status(400).json({ error: "item_id і кількість порцій" });
    const { rowCount } = await pool.query(
      `UPDATE fb_items SET portions_left = $1,
              is_stop_list = CASE WHEN $1::int = 0 THEN TRUE ELSE is_stop_list END,
              stop_reason = CASE WHEN $1::int = 0 THEN 'Закінчились порції' ELSE stop_reason END,
              stop_source = CASE WHEN $1::int = 0 THEN 'limit' ELSE stop_source END
        WHERE id = $2 AND organization_id = $3`, [n, item_id, org(req)]);
    if (!rowCount) return res.status(404).json({ error: "Позицію не знайдено" });
    broadcastToOrganization(org(req), { type: "fb_stop_list", item_id });
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Runs the automatic stock check now (when enabled in costing settings). */
router.post("/stop-list/refresh-auto", async (req, res) => {
  try {
    const r = await refreshAutoStopList(pool, org(req));
    if (r.stopped.length || r.released.length) broadcastToOrganization(org(req), { type: "fb_stop_list" });
    res.json(r);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/stop-list/clear", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE fb_items SET is_stop_list = FALSE, stop_reason = NULL, stop_source = NULL, stopped_at = NULL, stopped_by = NULL, stop_until = NULL
        WHERE organization_id = $1 AND is_stop_list = TRUE RETURNING id`,
      [org(req)]
    );
    broadcastToOrganization(org(req), { type: "fb_stop_list" });
    res.json({ cleared: rows.length });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// PRINT CARDS (Tech cards & semi-finished)
// ═══════════════════════════════════════════════════════════════════════════

router.get("/print-cards/items", async (req, res) => {
  try {
    const { category_id } = req.query;
    let where = `i.organization_id = $1`;
    const params: any[] = [org(req)];
    if (category_id && category_id !== "all") {
      params.push(category_id);
      where += ` AND i.category_id = $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT i.id, i.name, i.barcode, i.weight_g, i.price, i.category_id,
              c.name AS category_name,
              w.name AS workshop_name,
              i.tech_card
       FROM fb_items i
       LEFT JOIN fb_categories c ON c.id = i.category_id
       LEFT JOIN fb_workshops w ON w.id = i.workshop_id AND w.organization_id = i.organization_id
       WHERE ${where} AND (i.tech_card IS NOT NULL OR EXISTS (SELECT 1 FROM fb_recipe_cards rc WHERE rc.menu_item_id = i.id AND rc.organization_id = i.organization_id AND rc.is_active))
       ORDER BY c.name, i.name`,
      params
    );
    // Also include all items if tech_card filter returns nothing
    if (rows.length === 0) {
      const fallback = await pool.query(
        `SELECT i.id, i.name, i.barcode, i.weight_g, i.price, i.category_id,
                c.name AS category_name, w.name AS workshop_name
         FROM fb_items i
         LEFT JOIN fb_categories c ON c.id = i.category_id
         LEFT JOIN fb_workshops w ON w.id = i.workshop_id AND w.organization_id = i.organization_id
         WHERE i.organization_id = $1 ${category_id && category_id !== "all" ? "AND i.category_id = $2" : ""}
         ORDER BY c.name, i.name`,
        category_id && category_id !== "all" ? [org(req), category_id] : [org(req)]
      );
      return res.json({ items: fallback.rows });
    }
    res.json({ items: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// DELIVERY BOT SETTINGS
// ═══════════════════════════════════════════════════════════════════════════

router.get("/delivery-bot", async (req, res) => {
  try {
    await ensureAppsTables();
    let r = await pool.query(
      `SELECT * FROM fb_delivery_bot_settings WHERE organization_id = $1`, [org(req)]
    );
    if (!r.rows[0]) {
      const ins = await pool.query(
        `INSERT INTO fb_delivery_bot_settings (organization_id) VALUES ($1) RETURNING *`, [org(req)]
      );
      r = { rows: [ins.rows[0]] } as any;
    }
    const s = r.rows[0];
    s.active_category_ids = s.active_category_ids || [];
    res.json({ settings: s });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.put("/delivery-bot", async (req, res) => {
  try {
    await ensureAppsTables();
    const {
      bot_token, delivery_enabled, pickup_enabled, dine_in_enabled,
      language, contacts_html, pay_online, pay_cash, pay_card_on_delivery,
      active_category_ids,
    } = req.body;
    await pool.query(
      `INSERT INTO fb_delivery_bot_settings
         (organization_id, bot_token, delivery_enabled, pickup_enabled, dine_in_enabled,
          language, contacts_html, pay_online, pay_cash, pay_card_on_delivery, active_category_ids, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
       ON CONFLICT (organization_id) DO UPDATE SET
         bot_token=EXCLUDED.bot_token, delivery_enabled=EXCLUDED.delivery_enabled,
         pickup_enabled=EXCLUDED.pickup_enabled, dine_in_enabled=EXCLUDED.dine_in_enabled,
         language=EXCLUDED.language, contacts_html=EXCLUDED.contacts_html,
         pay_online=EXCLUDED.pay_online, pay_cash=EXCLUDED.pay_cash,
         pay_card_on_delivery=EXCLUDED.pay_card_on_delivery,
         active_category_ids=EXCLUDED.active_category_ids, updated_at=NOW()`,
      [org(req), bot_token||null, delivery_enabled??true, pickup_enabled??true, dine_in_enabled??false,
       language||'uk', contacts_html||null, pay_online??false, pay_cash??true, pay_card_on_delivery??true,
       JSON.stringify(active_category_ids||[])]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;
