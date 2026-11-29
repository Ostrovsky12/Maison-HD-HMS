import { Router } from "express";
import { db } from "@workspace/db";
import { requireAuth } from "../lib/auth.js";
import {
  ensureExciseSchema, exciseMode, normalizeUktzed, parseExciseStamp, resolveOrderExcise,
  suggestUktzedByName, upsertStamp, uktzedTitle, type ExciseNeed, type UktzedSuggestion,
} from "../lib/excise.js";

/**
 * /api/fb/excise — УКТЗЕД helper, open bottles and stamp scanning for orders.
 */
const router = Router();
router.use(requireAuth);
const DB = () => (db as any).$client;
const org = (req: any): number => req.user.organizationId;
const uid = (req: any): number | null => req.user?.userId ?? null;

router.use(async (_req, res, next) => {
  try { await ensureExciseSchema(DB()); next(); }
  catch (e: any) { res.status(500).json({ error: `Не вдалося підготувати облік акцизних марок: ${e.message}` }); }
});

// ─── УКТЗЕД helper ───────────────────────────────────────────────────────────

router.get("/uktzed/suggest", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const volumeL = req.query.volume ? Number(req.query.volume) : null;
    const exact = normalizeUktzed(q);
    const suggestions: UktzedSuggestion[] = [];
    if (exact) {
      suggestions.push({ code: exact, title: uktzedTitle(exact) ?? "Введений код", source: "dictionary", hint: "код введено вручну", alcohol: /^220[3-8]/.test(exact) });
    }
    const words = q.toLowerCase().split(/[\s,.;:()«»"]+/).filter(w => w.length >= 3).slice(0, 6);
    if (words.length) {
      // Codes this venue already uses for similarly named goods.
      const patterns = words.map(w => `%${w}%`);
      const { rows } = await DB().query(
        `SELECT name, uktzed_code FROM (
           SELECT name, uktzed_code FROM fb_items
            WHERE organization_id = $1 AND uktzed_code IS NOT NULL AND uktzed_code <> '' AND name ILIKE ANY($2::text[])
           UNION ALL
           SELECT name, uktzed_code FROM fb_ingredients
            WHERE organization_id = $1 AND uktzed_code IS NOT NULL AND uktzed_code <> '' AND name ILIKE ANY($2::text[])
         ) t LIMIT 50`, [org(req), patterns]);
      const scored = rows
        .map((r: any) => ({ r, code: normalizeUktzed(r.uktzed_code), score: words.filter(w => String(r.name).toLowerCase().includes(w)).length }))
        .filter((x: any) => x.code)
        .sort((a: any, b: any) => b.score - a.score);
      for (const { r, code } of scored) {
        if (suggestions.some(s => s.code === code)) continue;
        suggestions.push({ code: code!, title: uktzedTitle(code) ?? r.name, source: "history", hint: `як у «${r.name}»`, alcohol: /^220[3-8]/.test(code!) });
        if (suggestions.filter(s => s.source === "history").length >= 3) break;
      }
    }
    for (const s of suggestByNameSafe(q, volumeL)) {
      if (!suggestions.some(x => x.code === s.code)) suggestions.push(s);
    }
    res.json({ suggestions: suggestions.slice(0, 8) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

function suggestByNameSafe(q: string, volumeL: number | null) {
  try { return suggestUktzedByName(q, { volumeL: Number.isFinite(volumeL) ? volumeL : null }); } catch { return []; }
}

// ─── Bottles / stamps ────────────────────────────────────────────────────────

router.get("/stamps", async (req, res) => {
  try {
    const status = req.query.status ? String(req.query.status) : null;
    const ingredientId = req.query.ingredient_id ? Number(req.query.ingredient_id) : null;
    const { rows } = await DB().query(
      `SELECT s.*, i.name AS ingredient_name, i.uktzed_code AS ingredient_uktzed, fi.name AS item_name
         FROM fb_excise_stamps s
         LEFT JOIN fb_ingredients i ON i.id = s.ingredient_id
         LEFT JOIN fb_items fi ON fi.id = s.item_id
        WHERE s.organization_id = $1
          AND ($2::text IS NULL OR s.status = $2)
          AND ($3::int IS NULL OR s.ingredient_id = $3)
        ORDER BY COALESCE(s.opened_at, s.created_at) DESC
        LIMIT 300`, [org(req), status, ingredientId]);
    res.json({ stamps: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Excise ingredients staff can open a bottle of (for an unknown stamp). */
router.get("/ingredients", async (req, res) => {
  try {
    const { rows } = await DB().query(
      `SELECT i.id, i.name, i.unit, i.uktzed_code, i.alcohol_volume_pct, i.current_stock,
              (SELECT COUNT(*)::int FROM fb_excise_stamps s WHERE s.organization_id = i.organization_id AND s.ingredient_id = i.id AND s.status = 'open') AS open_count,
              (SELECT COUNT(*)::int FROM fb_excise_stamps s WHERE s.organization_id = i.organization_id AND s.ingredient_id = i.id AND s.status = 'in_stock') AS in_stock_count
         FROM fb_ingredients i
        WHERE i.organization_id = $1 AND i.is_active = true
          AND (i.is_excise = true OR i.category = 'Алкоголь' OR i.uktzed_code ~ '^(220[3-8]|240[2-4])')
        ORDER BY i.name`, [org(req)]);
    res.json({ ingredients: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

async function openStamp(orgId: number, raw: string, ingredientId: number | null, userId: number | null) {
  const parsed = parseExciseStamp(raw);
  if (!parsed) return { status: 400, body: { error: "Не схоже на акцизну марку. Відскануйте штрих-код марки або введіть серію та номер (напр. АБВГ123456)." } };
  const { rows: existing } = await DB().query(
    `SELECT * FROM fb_excise_stamps WHERE organization_id = $1 AND label = $2`, [orgId, parsed.label]);
  const known = existing[0];
  if (known && ["sold", "finished", "written_off"].includes(known.status)) {
    return { status: 409, body: { error: `Марку ${parsed.label} вже використано (${statusLabel(known.status)}). Перевірте, чи це та пляшка.` } };
  }
  if (known?.status === "open") return { status: 200, body: { stamp: known, already: true } };
  const targetIngredient = known?.ingredient_id ?? ingredientId;
  if (!targetIngredient) {
    return { status: 422, body: { needIngredient: true, parsed, error: "Марки немає в приходах. Оберіть, яку пляшку відкриваєте." } };
  }
  if (known?.ingredient_id && ingredientId && Number(known.ingredient_id) !== Number(ingredientId)) {
    return { status: 409, body: { error: "Ця марка прийшла на склад з іншим товаром. Перевірте пляшку." } };
  }
  const { rows: ing } = await DB().query(
    `SELECT id FROM fb_ingredients WHERE id = $1 AND organization_id = $2`, [targetIngredient, orgId]);
  if (!ing[0]) return { status: 404, body: { error: "Інгредієнт не знайдено" } };
  const stamp = known ?? await upsertStamp(DB(), orgId, parsed, raw, { ingredientId: targetIngredient, userId });
  const { rows } = await DB().query(
    `UPDATE fb_excise_stamps SET status = 'open', opened_at = NOW(), opened_by = $3,
            ingredient_id = COALESCE(ingredient_id, $4)
      WHERE id = $1 AND organization_id = $2 RETURNING *`, [stamp.id, orgId, userId, targetIngredient]);
  return { status: 200, body: { stamp: rows[0], opened: true } };
}

function statusLabel(status: string) {
  return ({ sold: "продано пляшкою", finished: "пляшку закінчено", written_off: "списано", open: "відкрита", in_stock: "на складі" } as Record<string, string>)[status] ?? status;
}

/** Open a bottle: scan its stamp once; portions/cocktails then use it automatically. */
router.post("/stamps/open", async (req, res) => {
  try {
    const raw = String(req.body?.raw ?? req.body?.stamp ?? "");
    const ingredientId = req.body?.ingredient_id ? Number(req.body.ingredient_id) : null;
    const result = await openStamp(org(req), raw, ingredientId, uid(req));
    res.status(result.status).json(result.body);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Bottle is empty: later portions need the next bottle's stamp. */
router.post("/stamps/:id/finish", async (req, res) => {
  try {
    const { rows } = await DB().query(
      `UPDATE fb_excise_stamps SET status = 'finished', finished_at = NOW(), finished_by = $3
        WHERE id = $1 AND organization_id = $2 AND status = 'open' RETURNING *`,
      [Number(req.params.id), org(req), uid(req)]);
    if (!rows[0]) return res.status(404).json({ error: "Відкриту пляшку не знайдено" });
    res.json({ stamp: rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Orders ──────────────────────────────────────────────────────────────────

async function orderExists(orgId: number, orderId: number) {
  const { rows } = await DB().query(`SELECT id, status FROM fb_orders WHERE id = $1 AND organization_id = $2`, [orderId, orgId]);
  return rows[0] ?? null;
}

router.get("/orders/:orderId", async (req, res) => {
  try {
    const orderId = Number(req.params.orderId);
    if (!(await orderExists(org(req), orderId))) return res.status(404).json({ error: "Замовлення не знайдено" });
    const excise = await resolveOrderExcise(DB(), org(req), orderId);
    res.json({ ...excise, mode: await exciseMode(DB(), org(req)) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/**
 * One scan box for the cashier: the server decides whether the stamp opens a
 * bottle for a pour/cocktail line or is a bottle sold whole.
 */
router.post("/orders/:orderId/scan", async (req, res) => {
  try {
    const orgId = org(req);
    const orderId = Number(req.params.orderId);
    const order = await orderExists(orgId, orderId);
    if (!order) return res.status(404).json({ error: "Замовлення не знайдено" });
    if (["billed", "cancelled"].includes(order.status)) return res.status(409).json({ error: "Замовлення вже закрите" });
    const raw = String(req.body?.raw ?? "");
    const parsed = parseExciseStamp(raw);
    if (!parsed) return res.status(400).json({ error: "Не схоже на акцизну марку. Відскануйте штрих-код марки або введіть серію та номер." });
    const targetOrderItem = req.body?.order_item_id ? Number(req.body.order_item_id) : null;
    const targetIngredient = req.body?.ingredient_id ? Number(req.body.ingredient_id) : null;

    const before = await resolveOrderExcise(DB(), orgId, orderId);
    const { rows: existing } = await DB().query(
      `SELECT * FROM fb_excise_stamps WHERE organization_id = $1 AND label = $2`, [orgId, parsed.label]);
    const known = existing[0];

    const bottleNeeds = before.lines.flatMap(l => l.missing.filter((m): m is Extract<ExciseNeed, { type: "open_bottle" }> => m.type === "open_bottle"));
    const unitNeeds = before.lines.flatMap(l => l.missing
      .filter((m): m is Extract<ExciseNeed, { type: "unit_stamps" }> => m.type === "unit_stamps")
      .map(m => ({ ...m, orderItemId: l.orderItemId })));

    // 1) Opening a bottle for a pour/cocktail line.
    const bottleNeed = bottleNeeds.find(n =>
      (targetIngredient && n.ingredientId === targetIngredient) ||
      (known?.ingredient_id && Number(known.ingredient_id) === n.ingredientId))
      ?? (!targetOrderItem && !known?.ingredient_id && bottleNeeds.length === 1 && unitNeeds.length === 0 ? bottleNeeds[0] : undefined);
    if (bottleNeed && !targetOrderItem) {
      const result = await openStamp(orgId, raw, bottleNeed.ingredientId, uid(req));
      if (result.status !== 200) return res.status(result.status).json(result.body);
      const after = await resolveOrderExcise(DB(), orgId, orderId);
      return res.json({ ...after, action: "opened", message: `Відкрито пляшку «${bottleNeed.ingredientName}»`, stamp: (result.body as any).stamp });
    }

    // 2) A bottle/can sold whole.
    const unitNeed = unitNeeds.find(n => targetOrderItem ? n.orderItemId === targetOrderItem
      : (known?.ingredient_id && n.ingredientId === Number(known.ingredient_id)) || (known?.item_id && n.itemId === Number(known.item_id)))
      ?? (!targetOrderItem ? unitNeeds.find(n => !n.ingredientId || !known?.ingredient_id) : undefined);
    if (unitNeed) {
      if (known && ["sold", "finished", "written_off", "open"].includes(known.status)) {
        return res.status(409).json({ error: `Марку ${parsed.label} вже використано (${statusLabel(known.status)}).` });
      }
      if (known?.ingredient_id && unitNeed.ingredientId && Number(known.ingredient_id) !== unitNeed.ingredientId) {
        return res.status(409).json({ error: "Ця марка прийшла на склад з іншим товаром. Перевірте пляшку." });
      }
      const { rows: taken } = await DB().query(
        `SELECT u.order_id FROM fb_excise_stamp_uses u
           JOIN fb_orders o ON o.id = u.order_id AND o.organization_id = u.organization_id
          WHERE u.organization_id = $1 AND u.stamp_id = (SELECT id FROM fb_excise_stamps WHERE organization_id = $1 AND label = $2)
            AND u.use_kind = 'unit' AND u.status = 'reserved' AND o.status NOT IN ('billed','cancelled') AND u.order_id <> $3
          LIMIT 1`, [orgId, parsed.label, orderId]);
      if (taken[0]) return res.status(409).json({ error: `Марку вже відскановано в іншому відкритому замовленні #${taken[0].order_id}.` });
      const stamp = known ?? await upsertStamp(DB(), orgId, parsed, raw, { ingredientId: unitNeed.ingredientId, itemId: unitNeed.itemId, userId: uid(req) });
      await DB().query(
        `INSERT INTO fb_excise_stamp_uses (organization_id, stamp_id, order_id, order_item_id, use_kind, status, created_by)
         VALUES ($1,$2,$3,$4,'unit','reserved',$5)
         ON CONFLICT (order_item_id, stamp_id) DO UPDATE SET status = 'reserved'`,
        [orgId, stamp.id, orderId, unitNeed.orderItemId, uid(req)]);
      const after = await resolveOrderExcise(DB(), orgId, orderId);
      return res.json({ ...after, action: "unit", message: `Марку додано до «${unitNeed.name}»`, stamp });
    }

    if (bottleNeeds.length > 1 && !known?.ingredient_id) {
      return res.status(422).json({
        needIngredient: true, parsed,
        options: bottleNeeds.map(n => ({ ingredientId: n.ingredientId, name: n.ingredientName })),
        error: "Оберіть, яку пляшку відкриваєте",
      });
    }
    return res.status(409).json({ error: before.complete ? "У замовленні вже всі марки на місці" : "Ця марка не підходить до жодної позиції замовлення" });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/orders/:orderId/stamps/:stampId", async (req, res) => {
  try {
    const orgId = org(req);
    await DB().query(
      `UPDATE fb_excise_stamp_uses SET status = 'released'
        WHERE organization_id = $1 AND order_id = $2 AND stamp_id = $3 AND status = 'reserved'`,
      [orgId, Number(req.params.orderId), Number(req.params.stampId)]);
    res.json(await resolveOrderExcise(DB(), orgId, Number(req.params.orderId)));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default router;
