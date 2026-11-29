import { Router } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAuth } from "../lib/auth.js";
import { openai } from "@workspace/integrations-openai-ai-server";
import { ensureExciseSchema, isExciseUktzed, normalizeUktzed, parseExciseStamp, upsertStamp } from "../lib/excise.js";
import {
  computeRecipeCost, consumeBatches, convertQty, ensureKitchenSchema, getCostingSettings, isVatPayerOn, normUnit, processLine,
  recalcForIngredients, recalcItemCost, recalcRecipe, receiptUnitCost, refreshAutoStopList, saveConfigSection, seasonalLoss, takeStock,
} from "../lib/kitchen.js";
import { compactXml, decodeText, detectInvoiceFile, normalizeAiReceiptLine, readXlsxRows } from "../lib/invoice-files.js";
import { addLog, assessIncoming, ensureHaccpSchema, recordIncomingControl, userName, type IncomingCheck } from "../lib/haccp.js";

const router = Router();
router.use(requireAuth);
const org = (req: any): number => req.user.organizationId;
const uid = (req: any): number => req.user.userId;

router.use(async (_req, res, next) => {
  try {
    const c = (db as any).$client;
    await ensureKitchenSchema(c); await ensureExciseSchema(c); await ensureHaccpSchema(c);
    next();
  }
  catch (e: any) { res.status(500).json({ error: `Не вдалося підготувати поля УКТЗЕД: ${e.message}` }); }
});

/**
 * Excise fields of an ingredient. Alcohol/tobacco must carry a valid УКТЗЕД:
 * it goes to every receipt line (bottle, portion, cocktail) made from it.
 */
function exciseFields(body: any, current?: any): { error?: string; isExcise: boolean; uktzed: string | null; alcoholPct: number | null } {
  const rawCode = body.uktzed_code !== undefined ? body.uktzed_code : current?.uktzed_code;
  const uktzed = normalizeUktzed(rawCode);
  if (rawCode && String(rawCode).trim() && !uktzed) {
    return { error: "Код УКТЗЕД має містити 4, 6, 8 або 10 цифр (напр. 2208 60 або 2208601100)", isExcise: false, uktzed: null, alcoholPct: null };
  }
  const category = body.category !== undefined ? body.category : current?.category;
  const flag = body.is_excise !== undefined ? body.is_excise === true || body.is_excise === "true" : current?.is_excise === true;
  const isExcise = flag || category === "Алкоголь" || isExciseUktzed(uktzed);
  const pctRaw = body.alcohol_volume_pct !== undefined ? body.alcohol_volume_pct : current?.alcohol_volume_pct;
  const alcoholPct = pctRaw === null || pctRaw === undefined || pctRaw === "" ? null : Number(pctRaw);
  if (alcoholPct !== null && (!Number.isFinite(alcoholPct) || alcoholPct < 0 || alcoholPct > 100)) {
    return { error: "Міцність має бути від 0 до 100 %", isExcise, uktzed, alcoholPct: null };
  }
  if (isExcise && !uktzed) {
    return { error: "Для алкоголю й тютюну обов'язковий код УКТЗЕД — він потрапляє у фіскальний чек. Скористайтеся підказкою за назвою або візьміть код із накладної.", isExcise, uktzed, alcoholPct };
  }
  return { isExcise, uktzed, alcoholPct };
}

/** Processing-loss norms and storage conditions of an ingredient (only the fields present in the body). */
function kitchenFields(body: any): { error?: string; v: Record<string, any> } {
  const v: Record<string, any> = {};
  const pct = (f: string) => {
    if (body[f] === undefined) return;
    if (body[f] === null || body[f] === "") { v[f] = null; return; }
    const n = Number(body[f]);
    if (!Number.isFinite(n) || n < 0 || n >= 100) throw new Error("Відсоток втрат має бути від 0 до 99");
    v[f] = n;
  };
  const temp = (f: string) => {
    if (body[f] === undefined) return;
    if (body[f] === null || body[f] === "") { v[f] = null; return; }
    const n = Number(body[f]);
    if (!Number.isFinite(n) || n < -60 || n > 100) throw new Error("Температура зберігання має бути від −60 до 100 °C");
    v[f] = n;
  };
  try {
    pct("cold_loss_pct"); pct("hot_loss_pct"); temp("storage_temp_min"); temp("storage_temp_max");
    if (body.shelf_life_days !== undefined) {
      const n = body.shelf_life_days === null || body.shelf_life_days === "" ? null : Number(body.shelf_life_days);
      if (n !== null && (!Number.isInteger(n) || n < 0 || n > 3650)) throw new Error("Термін придатності — ціле число днів");
      v.shelf_life_days = n;
    }
    if (body.seasonal_losses !== undefined) {
      if (body.seasonal_losses === null) v.seasonal_losses = null;
      else {
        if (!Array.isArray(body.seasonal_losses)) throw new Error("Сезонні норми — список періодів");
        v.seasonal_losses = body.seasonal_losses.map((s: any) => {
          const from = String(s?.from ?? ""), to = String(s?.to ?? ""), p = Number(s?.pct);
          if (!/^\d\d-\d\d$/.test(from) || !/^\d\d-\d\d$/.test(to) || !Number.isFinite(p) || p < 0 || p >= 100) {
            throw new Error("Сезонна норма: дати у форматі ММ-ДД і відсоток від 0 до 99");
          }
          return { from, to, pct: p };
        });
      }
    }
    if (v.storage_temp_min != null && v.storage_temp_max != null && v.storage_temp_min > v.storage_temp_max) {
      throw new Error("Мінімальна температура зберігання більша за максимальну");
    }
  } catch (e: any) { return { error: e.message, v }; }
  return { v };
}

// ═══════════════════════════════════════════════════════════════════════════
// COST ACCOUNTING BRIDGE — автоматичні бухгалтерські проводки для складу
// НП(С)БО 9 «Запаси»: 281 Товари, 631 Пост., 902 СВОТ, 947 Нестача, 719 Надлишок
// ═══════════════════════════════════════════════════════════════════════════

async function ensureAccPeriodWH(db_: any, orgId: number, dateStr: string): Promise<number | null> {
  const d = new Date(dateStr);
  const year = d.getFullYear(), month = d.getMonth() + 1;
  const { rows } = await db_.query(
    `SELECT id FROM acc_periods WHERE organization_id=$1 AND year=$2 AND month=$3 LIMIT 1`,
    [orgId, year, month]
  );
  if (rows[0]) return rows[0].id;
  const { rows: ins } = await db_.query(
    `INSERT INTO acc_periods (organization_id, year, month, status)
     VALUES ($1,$2,$3,'open') ON CONFLICT DO NOTHING RETURNING id`,
    [orgId, year, month]
  );
  if (ins[0]) return ins[0].id;
  const { rows: sel2 } = await db_.query(
    `SELECT id FROM acc_periods WHERE organization_id=$1 AND year=$2 AND month=$3 LIMIT 1`,
    [orgId, year, month]
  );
  return sel2[0]?.id ?? null;
}

async function getAccIdWH(db_: any, orgId: number, code: string): Promise<number | null> {
  const { rows } = await db_.query(
    `SELECT id FROM acc_accounts WHERE organization_id=$1 AND code=$2 LIMIT 1`,
    [orgId, code]
  );
  return rows[0]?.id ?? null;
}

async function postInventoryEntry(db_: any, params: {
  orgId: number; dateStr: string;
  debitCode: string; creditCode: string;
  amount: number; description: string; userId: number;
}): Promise<number | null> {
  if (params.amount < 0.01) return null;
  // Inside a transaction a failed INSERT would abort the whole stock operation:
  // isolate the accounting entry in a savepoint.
  const inTx = typeof db_.release === "function";
  if (inTx) await db_.query("SAVEPOINT acc_entry");
  try {
    const periodId = await ensureAccPeriodWH(db_, params.orgId, params.dateStr);
    const debitId  = periodId ? await getAccIdWH(db_, params.orgId, params.debitCode) : null;
    const creditId = periodId ? await getAccIdWH(db_, params.orgId, params.creditCode) : null;
    if (!periodId || !debitId || !creditId) {
      if (inTx) await db_.query("RELEASE SAVEPOINT acc_entry");
      return null;
    }
    const { rows } = await db_.query(`
      INSERT INTO acc_entries
        (organization_id, entry_date, period_id, debit_account_id, credit_account_id,
         amount, currency, description, is_manual, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,'UAH',$7,false,$8) RETURNING id`,
      [params.orgId, params.dateStr, periodId, debitId, creditId,
       params.amount, params.description, params.userId]
    );
    if (inTx) await db_.query("RELEASE SAVEPOINT acc_entry");
    return rows[0]?.id ?? null;
  } catch {
    if (inTx) await db_.query("ROLLBACK TO SAVEPOINT acc_entry").catch(() => {});
    return null; // ніколи не ламає складську операцію через бухгалтерію
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// SUPPLIERS — Постачальники
// ═══════════════════════════════════════════════════════════════════════════

router.get("/suppliers", async (req, res) => {
  try {
    const result = await db.execute(sql`
      SELECT s.*, COUNT(i.id) AS ingredient_count
      FROM fb_suppliers s
      LEFT JOIN fb_ingredients i ON i.supplier_id = s.id AND i.is_active = true
      WHERE s.organization_id = ${org(req)} AND s.is_active = true
      GROUP BY s.id ORDER BY s.name
    `);
    res.json({ suppliers: result.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/suppliers", async (req, res) => {
  try {
    const { name, contact_name, phone, email, address, edrpou, ipn, is_vat_payer, payment_terms, delivery_days, notes } = req.body;
    if (!name) return res.status(400).json({ error: "name required" });
    const r = await db.execute(sql`
      INSERT INTO fb_suppliers (organization_id, name, contact_name, phone, email, address, edrpou, ipn, is_vat_payer, payment_terms, delivery_days, notes)
      VALUES (${org(req)}, ${name}, ${contact_name || null}, ${phone || null}, ${email || null}, ${address || null}, ${edrpou || null}, ${ipn || null}, ${is_vat_payer || false}, ${payment_terms || "готівка"}, ${delivery_days || 1}, ${notes || null})
      RETURNING *
    `);
    res.json({ supplier: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/suppliers/:id", async (req, res) => {
  try {
    const { name, contact_name, phone, email, address, edrpou, ipn, is_vat_payer, payment_terms, delivery_days, notes } = req.body;
    const r = await db.execute(sql`
      UPDATE fb_suppliers SET
        name = COALESCE(${name || null}, name),
        contact_name = COALESCE(${contact_name || null}, contact_name),
        phone = COALESCE(${phone || null}, phone),
        email = COALESCE(${email || null}, email),
        address = COALESCE(${address || null}, address),
        edrpou = COALESCE(${edrpou || null}, edrpou),
        ipn = COALESCE(${ipn || null}, ipn),
        is_vat_payer = COALESCE(${is_vat_payer ?? null}, is_vat_payer),
        payment_terms = COALESCE(${payment_terms || null}, payment_terms),
        delivery_days = COALESCE(${delivery_days ?? null}, delivery_days),
        notes = COALESCE(${notes || null}, notes),
        updated_at = NOW()
      WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}
      RETURNING *
    `);
    if (!r.rows.length) return res.status(404).json({ error: "Not found" });
    res.json({ supplier: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/suppliers/:id", async (req, res) => {
  try {
    await db.execute(sql`UPDATE fb_suppliers SET is_active = false, updated_at = NOW() WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}`);
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// INGREDIENTS — Інгредієнти / Склад
// ═══════════════════════════════════════════════════════════════════════════

router.get("/ingredients", async (req, res) => {
  try {
    const { search, category, low_stock } = req.query;
    const searchVal = search ? `%${search}%` : null;
    const catVal = category || null;
    const lowStockOnly = low_stock === "true";
    const result = await db.execute(sql`
      SELECT i.*, s.name AS supplier_name
      FROM fb_ingredients i
      LEFT JOIN fb_suppliers s ON s.id = i.supplier_id
      WHERE i.organization_id = ${org(req)} AND i.is_active = true
        AND (${searchVal}::text IS NULL OR i.name ILIKE ${searchVal})
        AND (${catVal}::text IS NULL OR i.category = ${catVal})
        AND (NOT ${lowStockOnly} OR i.current_stock <= i.min_stock)
      ORDER BY i.category NULLS LAST, i.name
    `);
    const today = new Date();
    res.json({ ingredients: (result.rows as any[]).map(i => ({
      ...i,
      // Cold-processing loss for today (seasonal norms: potatoes, carrots, beets…)
      current_cold_loss_pct: seasonalLoss(i.seasonal_losses, Number(i.cold_loss_pct) || 0, today),
    })) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/ingredients", async (req, res) => {
  try {
    const { name, unit, category, current_stock, min_stock, cost_per_unit, supplier_id, barcode } = req.body;
    if (!name) return res.status(400).json({ error: "name required" });
    const excise = exciseFields(req.body);
    if (excise.error) return res.status(400).json({ error: excise.error, field: "uktzed_code" });
    const k = kitchenFields(req.body);
    if (k.error) return res.status(400).json({ error: k.error });
    const r = await db.execute(sql`
      INSERT INTO fb_ingredients (organization_id, name, unit, category, current_stock, min_stock, cost_per_unit, supplier_id, barcode,
        is_excise, uktzed_code, alcohol_volume_pct,
        cold_loss_pct, hot_loss_pct, seasonal_losses, storage_temp_min, storage_temp_max, shelf_life_days)
      VALUES (${org(req)}, ${name}, ${normUnit(unit) || "кг"}, ${category || null}, ${current_stock || 0}, ${min_stock || 0}, ${cost_per_unit || 0}, ${supplier_id || null}, ${barcode || null},
        ${excise.isExcise}, ${excise.uktzed}, ${excise.alcoholPct},
        ${k.v.cold_loss_pct ?? null}, ${k.v.hot_loss_pct ?? null}, ${k.v.seasonal_losses === undefined ? null : JSON.stringify(k.v.seasonal_losses)}::jsonb,
        ${k.v.storage_temp_min ?? null}, ${k.v.storage_temp_max ?? null}, ${k.v.shelf_life_days ?? null})
      RETURNING *
    `);
    res.json({ ingredient: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/ingredients/:id", async (req, res) => {
  try {
    const { name, unit, category, current_stock, min_stock, cost_per_unit, supplier_id, barcode } = req.body;
    const [current] = (await db.execute(sql`
      SELECT category, is_excise, uktzed_code, alcohol_volume_pct FROM fb_ingredients
       WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}
    `)).rows as any[];
    if (!current) return res.status(404).json({ error: "Not found" });
    const excise = exciseFields(req.body, current);
    if (excise.error) return res.status(400).json({ error: excise.error, field: "uktzed_code" });
    const k = kitchenFields(req.body);
    if (k.error) return res.status(400).json({ error: k.error });
    const has = (f: string) => Object.prototype.hasOwnProperty.call(k.v, f);
    const r = await db.execute(sql`
      UPDATE fb_ingredients SET
        cold_loss_pct = CASE WHEN ${has("cold_loss_pct")} THEN ${k.v.cold_loss_pct ?? null}::numeric ELSE cold_loss_pct END,
        hot_loss_pct = CASE WHEN ${has("hot_loss_pct")} THEN ${k.v.hot_loss_pct ?? null}::numeric ELSE hot_loss_pct END,
        seasonal_losses = CASE WHEN ${has("seasonal_losses")} THEN ${JSON.stringify(k.v.seasonal_losses ?? null)}::jsonb ELSE seasonal_losses END,
        storage_temp_min = CASE WHEN ${has("storage_temp_min")} THEN ${k.v.storage_temp_min ?? null}::numeric ELSE storage_temp_min END,
        storage_temp_max = CASE WHEN ${has("storage_temp_max")} THEN ${k.v.storage_temp_max ?? null}::numeric ELSE storage_temp_max END,
        shelf_life_days = CASE WHEN ${has("shelf_life_days")} THEN ${k.v.shelf_life_days ?? null}::int ELSE shelf_life_days END,
        is_excise = ${excise.isExcise},
        uktzed_code = ${excise.uktzed},
        alcohol_volume_pct = ${excise.alcoholPct},
        name = COALESCE(${name || null}, name),
        unit = COALESCE(${unit ? normUnit(unit) : null}, unit),
        category = COALESCE(${category || null}, category),
        current_stock = COALESCE(${current_stock ?? null}, current_stock),
        min_stock = COALESCE(${min_stock ?? null}, min_stock),
        cost_per_unit = COALESCE(${cost_per_unit ?? null}, cost_per_unit),
        supplier_id = COALESCE(${supplier_id ?? null}, supplier_id),
        barcode = COALESCE(${barcode || null}, barcode),
        updated_at = NOW()
      WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}
      RETURNING *
    `);
    if (!r.rows.length) return res.status(404).json({ error: "Not found" });
    res.json({ ingredient: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/ingredients/:id", async (req, res) => {
  try {
    await db.execute(sql`UPDATE fb_ingredients SET is_active = false, updated_at = NOW() WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}`);
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// RECIPE CARDS — Технологічні карти
// Брутто → (холодна обробка) → нетто → (теплова обробка) → вихід.
// Собівартість рахується з БРУТТО за поточними (середньозваженими) цінами
// складу, з перерахунком одиниць і діленням на вихід (кількість порцій).
// ═══════════════════════════════════════════════════════════════════════════

const RECIPE_FIELDS = [
  "menu_item_id", "name", "yield_quantity", "yield_unit", "prep_time_min", "cook_time_min", "technology", "notes",
  "nutrition_proteins", "nutrition_fats", "nutrition_carbs", "nutrition_calories", "markup_pct", "storage_temp", "storage_days",
  "allergens", "card_number", "is_semi_finished", "output_weight", "haccp_core_temp_c", "haccp_hold_minutes",
  "haccp_cool_to_c", "haccp_cool_minutes", "haccp_hazards", "shelf_life_hours",
] as const;
const RECIPE_NUMERIC = new Set(["yield_quantity", "prep_time_min", "cook_time_min", "nutrition_proteins", "nutrition_fats",
  "nutrition_carbs", "nutrition_calories", "markup_pct", "storage_days", "output_weight", "haccp_core_temp_c",
  "haccp_hold_minutes", "haccp_cool_to_c", "haccp_cool_minutes", "shelf_life_hours", "menu_item_id"]);

/** Validated subset of recipe-card fields present in the body. */
async function recipeFields(body: any, orgId: number): Promise<{ error?: string; v: Record<string, any> }> {
  const v: Record<string, any> = {};
  for (const f of RECIPE_FIELDS) {
    if (body[f] === undefined) continue;
    let val = body[f];
    if (val === "" ) val = null;
    if (val !== null && RECIPE_NUMERIC.has(f)) {
      const n = Number(val);
      if (!Number.isFinite(n) || n < -50) return { error: `Поле ${f}: потрібне число`, v };
      val = n;
    }
    if (f === "is_semi_finished") val = val === true || val === "true";
    if (f === "yield_unit" && val) val = normUnit(val);
    v[f] = val;
  }
  if (v.yield_quantity !== undefined && !(Number(v.yield_quantity) > 0)) return { error: "Вихід (кількість порцій) має бути більше нуля", v };
  if (v.menu_item_id) {
    const { rows } = await (db as any).$client.query(`SELECT id FROM fb_items WHERE id = $1 AND organization_id = $2`, [v.menu_item_id, orgId]);
    if (!rows.length) return { error: "Страву меню не знайдено", v };
  }
  return { v };
}

router.get("/recipes", async (req, res) => {
  try {
    const semiOnly = req.query.semi === "true";
    const result = await db.execute(sql`
      SELECT rc.*, fi.name AS menu_item_name, fi.price AS menu_item_price,
        CASE WHEN fi.price > 0 AND rc.cost_per_portion > 0
          THEN ROUND((1 - rc.cost_per_portion / fi.price::numeric) * 100, 1)
          ELSE NULL END AS margin_pct,
        CASE WHEN fi.price > 0 AND rc.cost_per_portion > 0
          THEN ROUND(rc.cost_per_portion / fi.price::numeric * 100, 1)
          ELSE NULL END AS food_cost_pct
      FROM fb_recipe_cards rc
      LEFT JOIN fb_items fi ON fi.id = rc.menu_item_id AND fi.organization_id = rc.organization_id
      WHERE rc.organization_id = ${org(req)} AND rc.is_active = true
        AND (NOT ${semiOnly} OR rc.is_semi_finished = true)
      ORDER BY rc.is_semi_finished DESC, rc.name
    `);
    res.json({ recipes: result.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/recipes/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [recipe] = (await db.execute(sql`
      SELECT rc.*, fi.name AS menu_item_name, fi.price AS menu_item_price
      FROM fb_recipe_cards rc
      LEFT JOIN fb_items fi ON fi.id = rc.menu_item_id AND fi.organization_id = rc.organization_id
      WHERE rc.id = ${id} AND rc.organization_id = ${org(req)}
    `)).rows as any[];
    if (!recipe) return res.status(404).json({ error: "Not found" });

    const items = (await db.execute(sql`
      SELECT rci.*, COALESCE(rci.cold_loss_pct, rci.loss_pct, 0) AS cold_loss_pct,
        COALESCE(i.name, s.name || ' (н/ф)') AS ingredient_name,
        COALESCE(i.unit, s.yield_unit) AS ingredient_unit, i.cost_per_unit
      FROM fb_recipe_card_items rci
      LEFT JOIN fb_ingredients i ON i.id = rci.ingredient_id AND i.organization_id = ${org(req)}
      LEFT JOIN fb_recipe_cards s ON s.id = rci.semi_recipe_id AND s.organization_id = ${org(req)}
      WHERE rci.recipe_id = ${id}
      ORDER BY rci.id
    `)).rows;

    const costing = await computeRecipeCost((db as any).$client, org(req), id);
    res.json({ recipe, items, costing });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/recipes", async (req, res) => {
  try {
    const f = await recipeFields(req.body, org(req));
    if (f.error) return res.status(400).json({ error: f.error });
    const v = f.v;
    if (!v.name) return res.status(400).json({ error: "name required" });
    const r = await db.execute(sql`
      INSERT INTO fb_recipe_cards (organization_id, menu_item_id, name, yield_quantity, yield_unit, prep_time_min, cook_time_min, technology, notes,
        nutrition_proteins, nutrition_fats, nutrition_carbs, nutrition_calories, markup_pct, storage_temp, storage_days, allergens, card_number,
        is_semi_finished, output_weight, haccp_core_temp_c, haccp_hold_minutes, haccp_cool_to_c, haccp_cool_minutes, haccp_hazards, shelf_life_hours)
      VALUES (${org(req)}, ${v.menu_item_id ?? null}, ${v.name}, ${v.yield_quantity ?? 1}, ${v.yield_unit || "пор"},
        ${v.prep_time_min ?? 15}, ${v.cook_time_min ?? 15}, ${v.technology ?? null}, ${v.notes ?? null},
        ${v.nutrition_proteins ?? null}, ${v.nutrition_fats ?? null}, ${v.nutrition_carbs ?? null}, ${v.nutrition_calories ?? null},
        ${v.markup_pct ?? 200}, ${v.storage_temp ?? null}, ${v.storage_days ?? null}, ${v.allergens ?? null}, ${v.card_number ?? null},
        ${v.is_semi_finished ?? false}, ${v.output_weight ?? null}, ${v.haccp_core_temp_c ?? null}, ${v.haccp_hold_minutes ?? null},
        ${v.haccp_cool_to_c ?? null}, ${v.haccp_cool_minutes ?? null}, ${v.haccp_hazards ?? null}, ${v.shelf_life_hours ?? null})
      RETURNING *
    `);
    res.json({ recipe: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/recipes/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const f = await recipeFields(req.body, org(req));
    if (f.error) return res.status(400).json({ error: f.error });
    const sets: string[] = [];
    const vals: any[] = [];
    for (const [k, val] of Object.entries(f.v)) {
      if (k === "name" && !val) continue;
      vals.push(val);
      sets.push(`${k} = $${vals.length}`);
    }
    vals.push(id, org(req));
    const db_ = (db as any).$client;
    const { rows } = await db_.query(
      `UPDATE fb_recipe_cards SET ${[...sets, "updated_at = NOW()"].join(", ")}
        WHERE id = $${vals.length - 1} AND organization_id = $${vals.length} RETURNING *`, vals);
    if (!rows.length) return res.status(404).json({ error: "Not found" });
    // Yield or menu link changed → cost per portion and the menu item cost change too.
    await recalcRecipe(db_, org(req), id);
    res.json({ recipe: rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/recipes/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const { rows } = await db_.query(
      `UPDATE fb_recipe_cards SET is_active = false, updated_at = NOW() WHERE id = $1 AND organization_id = $2 RETURNING menu_item_id`,
      [parseInt(req.params.id), org(req)]);
    if (rows[0]?.menu_item_id) {
      await recalcItemCost(db_, org(req), Number(rows[0].menu_item_id));
    }
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Recipe items: brutto, cold/hot losses → netto/output; ingredient or semi-finished.
router.put("/recipes/:id/items", async (req, res) => {
  const recipeId = parseInt(req.params.id);
  const orgId = org(req);
  const db_ = (db as any).$client;
  const { items } = req.body as { items: Array<{
    ingredient_id?: number | string | null; semi_recipe_id?: number | string | null;
    gross_quantity: number; unit: string; cold_loss_pct?: number; loss_pct?: number; hot_loss_pct?: number; notes?: string;
  }> };
  if (!Array.isArray(items)) return res.status(400).json({ error: "items required" });
  const client = await db_.connect();
  try {
    await client.query("BEGIN");
    const { rows: [card] } = await client.query(
      `SELECT id FROM fb_recipe_cards WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [recipeId, orgId]);
    if (!card) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Техкарту не знайдено" }); }

    const ingIds = items.map(i => Number(i.ingredient_id)).filter(n => Number.isSafeInteger(n) && n > 0);
    const semiIds = items.map(i => Number(i.semi_recipe_id)).filter(n => Number.isSafeInteger(n) && n > 0);
    const { rows: okIng } = await client.query(`SELECT id FROM fb_ingredients WHERE organization_id = $1 AND id = ANY($2::int[])`, [orgId, ingIds]);
    const { rows: okSemi } = await client.query(
      `SELECT id FROM fb_recipe_cards WHERE organization_id = $1 AND id = ANY($2::int[]) AND is_active AND is_semi_finished`, [orgId, semiIds]);
    const ingSet = new Set(okIng.map((r: any) => Number(r.id))), semiSet = new Set(okSemi.map((r: any) => Number(r.id)));

    await client.query(`DELETE FROM fb_recipe_card_items WHERE recipe_id = $1`, [recipeId]);
    for (const item of items) {
      const ingId = Number(item.ingredient_id) || null, semiId = Number(item.semi_recipe_id) || null;
      if (!ingId && !semiId) continue;
      if (ingId && !ingSet.has(ingId)) throw Object.assign(new Error("Інгредієнт не належить закладу"), { status: 400 });
      if (semiId && !semiSet.has(semiId)) throw Object.assign(new Error("Напівфабрикат не знайдено"), { status: 400 });
      if (semiId === recipeId) throw Object.assign(new Error("Техкарта не може містити саму себе"), { status: 400 });
      const gross = Number(item.gross_quantity);
      if (!Number.isFinite(gross) || gross <= 0) throw Object.assign(new Error("Брутто має бути більше нуля"), { status: 400 });
      const cold = Number(item.cold_loss_pct ?? item.loss_pct ?? 0) || 0, hot = Number(item.hot_loss_pct ?? 0) || 0;
      if (cold < 0 || cold >= 100 || hot < 0 || hot >= 100) throw Object.assign(new Error("Втрати мають бути від 0 до 99 %"), { status: 400 });
      const { net, output } = processLine(gross, cold, hot);
      await client.query(
        `INSERT INTO fb_recipe_card_items (recipe_id, ingredient_id, semi_recipe_id, gross_quantity, net_quantity, output_quantity, unit,
           loss_pct, cold_loss_pct, hot_loss_pct, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [recipeId, ingId && !semiId ? ingId : null, semiId, gross, net, output, normUnit(item.unit) || "г", cold, cold, hot, item.notes || null]);
    }
    await client.query("COMMIT");
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    return res.status(e.status || 500).json({ error: e.message });
  }
  client.release();
  try {
    const costing = await recalcRecipe(db_, orgId, recipeId);
    res.json({ success: true, cost_per_portion: costing?.cost_per_portion ?? 0, costing });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Live costing (current prices) of a tech card.
router.get("/recipes/:id/costing", async (req, res) => {
  try {
    const c = await computeRecipeCost((db as any).$client, org(req), parseInt(req.params.id));
    if (!c) return res.status(404).json({ error: "Not found" });
    res.json({ costing: c });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Recalculate every tech card and menu item cost of the venue (after price changes or an import).
router.post("/recipes/recalc-all", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const { rows } = await db_.query(`SELECT id FROM fb_recipe_cards WHERE organization_id = $1 AND is_active ORDER BY is_semi_finished DESC, id`, [org(req)]);
    const seen = new Set<number>();
    for (const r of rows) await recalcRecipe(db_, org(req), Number(r.id), seen);
    const { rows: ings } = await db_.query(`SELECT id FROM fb_ingredients WHERE organization_id = $1 AND is_active`, [org(req)]);
    await recalcForIngredients(db_, org(req), ings.map((i: any) => Number(i.id)));
    res.json({ success: true, recipes: rows.length });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Калькуляційні карти: numbered, dated snapshots issued from the tech card.
router.get("/recipes/:id/costing-cards", async (req, res) => {
  try {
    const { rows } = await (db as any).$client.query(
      `SELECT * FROM fb_costing_cards WHERE organization_id = $1 AND recipe_id = $2 ORDER BY created_at DESC LIMIT 100`,
      [org(req), parseInt(req.params.id)]);
    res.json({ cards: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/recipes/:id/costing-cards", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const orgId = org(req), recipeId = parseInt(req.params.id);
    const { rows: [card] } = await db_.query(
      `SELECT rc.*, fi.price AS menu_item_price FROM fb_recipe_cards rc
         LEFT JOIN fb_items fi ON fi.id = rc.menu_item_id AND fi.organization_id = rc.organization_id
        WHERE rc.id = $1 AND rc.organization_id = $2`, [recipeId, orgId]);
    if (!card) return res.status(404).json({ error: "Not found" });
    const c = await recalcRecipe(db_, orgId, recipeId);
    if (!c) return res.status(404).json({ error: "Not found" });
    const settings = await getCostingSettings(db_, orgId);
    const validFrom = typeof req.body?.valid_from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.valid_from)
      ? req.body.valid_from : new Date().toISOString().slice(0, 10);
    const markup = Number(card.markup_pct ?? 200);
    const selling = Number(card.menu_item_price) > 0 ? Number(card.menu_item_price) : Math.round(c.cost_per_portion * (1 + markup / 100) * 100) / 100;
    const { rows: [{ n }] } = await db_.query(
      `SELECT COUNT(*)::int + 1 AS n FROM fb_costing_cards WHERE organization_id = $1 AND recipe_id = $2`, [orgId, recipeId]);
    const number = `${card.card_number || `ТК-${recipeId}`}/К${n}`;
    const { rows: [saved] } = await db_.query(
      `INSERT INTO fb_costing_cards (organization_id, recipe_id, card_number, valid_from, vat_payer, yield_quantity, yield_unit,
         cost_per_portion, markup_pct, selling_price, lines, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) RETURNING *`,
      [orgId, recipeId, number, validFrom, isVatPayerOn(settings, validFrom), c.yield_quantity, c.yield_unit,
       c.cost_per_portion, markup, selling, JSON.stringify(c.lines), uid(req)]);
    res.json({ card: saved, warnings: c.warnings });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// STOCK RECEIPTS — Накладні (приходи)
// ═══════════════════════════════════════════════════════════════════════════

router.get("/receipts", async (req, res) => {
  try {
    const { status, supplier_id, payment_type, date_from, date_to } = req.query;
    const statusVal = status || null;
    const supplierVal = supplier_id ? parseInt(supplier_id as string) : null;
    const paymentVal = payment_type || null;
    const dateFromVal = date_from || null;
    const dateToVal = date_to || null;

    const result = await db.execute(sql`
      SELECT sr.*, s.name AS supplier_name,
        COUNT(sri.id) AS item_count
      FROM fb_stock_receipts sr
      LEFT JOIN fb_suppliers s ON s.id = sr.supplier_id
      LEFT JOIN fb_stock_receipt_items sri ON sri.receipt_id = sr.id
      WHERE sr.organization_id = ${org(req)}
        AND (${statusVal}::text IS NULL OR sr.status = ${statusVal})
        AND (${supplierVal}::int IS NULL OR sr.supplier_id = ${supplierVal})
        AND (${paymentVal}::text IS NULL OR sr.payment_type = ${paymentVal})
        AND (${dateFromVal}::date IS NULL OR sr.receipt_date >= ${dateFromVal}::date)
        AND (${dateToVal}::date IS NULL OR sr.receipt_date <= ${dateToVal}::date)
      GROUP BY sr.id, s.name
      ORDER BY sr.receipt_date DESC, sr.created_at DESC
    `);

    const debtResult = await db.execute(sql`
      SELECT
        COALESCE(SUM(CASE WHEN payment_type = 'unpaid' THEN total_amount ELSE 0 END), 0) AS total_unpaid,
        COALESCE(SUM(CASE WHEN payment_type = 'cash' THEN total_amount ELSE 0 END), 0) AS total_cash,
        COALESCE(SUM(CASE WHEN payment_type = 'bank' THEN total_amount ELSE 0 END), 0) AS total_bank,
        COUNT(CASE WHEN payment_type = 'unpaid' THEN 1 END) AS count_unpaid
      FROM fb_stock_receipts
      WHERE organization_id = ${org(req)} AND status != 'cancelled'
    `);

    res.json({ receipts: result.rows, summary: debtResult.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/receipts/:id", async (req, res) => {
  try {
    const [receipt] = (await db.execute(sql`
      SELECT sr.*, s.name AS supplier_name
      FROM fb_stock_receipts sr
      LEFT JOIN fb_suppliers s ON s.id = sr.supplier_id
      WHERE sr.id = ${parseInt(req.params.id)} AND sr.organization_id = ${org(req)}
    `)).rows as any[];
    if (!receipt) return res.status(404).json({ error: "Not found" });

    const items = (await db.execute(sql`
      SELECT sri.*, i.name AS ingredient_name, i.unit AS ingredient_unit, i.current_stock
      FROM fb_stock_receipt_items sri
      LEFT JOIN fb_ingredients i ON i.id = sri.ingredient_id
      WHERE sri.receipt_id = ${parseInt(req.params.id)}
      ORDER BY sri.id
    `)).rows;

    res.json({ receipt, items });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/receipts", async (req, res) => {
  try {
    const { supplier_id, receipt_no, receipt_date, notes, invoice_image, payment_type } = req.body;
    const r = await db.execute(sql`
      INSERT INTO fb_stock_receipts (organization_id, supplier_id, receipt_no, receipt_date, notes, invoice_image, created_by, payment_type)
      VALUES (${org(req)}, ${supplier_id || null}, ${receipt_no || null}, ${receipt_date || new Date().toISOString().split("T")[0]}, ${notes || null}, ${invoice_image || null}, ${uid(req)}, ${payment_type || "unpaid"})
      RETURNING id, organization_id, supplier_id, receipt_no, receipt_date, notes, status, total_amount, payment_type, created_at
    `);
    res.json({ receipt: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/receipts/:id", async (req, res) => {
  try {
    const { supplier_id, receipt_no, receipt_date, notes, status, payment_type, invoice_image } = req.body;
    // Stock moves only through /confirm and /cancel; PATCH may only send a receipt back to draft wording.
    if (status && status !== "draft") return res.status(400).json({ error: "Статус змінюється кнопками «Провести» або «Сторно»" });
    if (supplier_id) {
      const ok = (await db.execute(sql`SELECT id FROM fb_suppliers WHERE id = ${supplier_id} AND organization_id = ${org(req)}`)).rows.length;
      if (!ok) return res.status(400).json({ error: "Постачальника не знайдено" });
    }
    const r = await db.execute(sql`
      UPDATE fb_stock_receipts SET
        supplier_id = COALESCE(${supplier_id ?? null}, supplier_id),
        receipt_no = COALESCE(${receipt_no || null}, receipt_no),
        receipt_date = CASE WHEN status = 'draft' THEN COALESCE(${receipt_date || null}::date, receipt_date) ELSE receipt_date END,
        notes = COALESCE(${notes || null}, notes),
        payment_type = COALESCE(${payment_type || null}, payment_type),
        invoice_image = CASE WHEN ${invoice_image !== undefined} THEN ${invoice_image || null} ELSE invoice_image END,
        updated_at = NOW()
      WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}
      RETURNING *
    `);
    if (!r.rows.length) return res.status(404).json({ error: "Not found" });
    res.json({ receipt: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

const dateOrNull = (v: unknown): string | null => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10)) ? v.slice(0, 10) : null;
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

router.put("/receipts/:id/items", async (req, res) => {
  const receiptId = parseInt(req.params.id);
  const orgId = org(req);
  const db_ = (db as any).$client;
  const { items } = req.body as { items: Array<{
    ingredient_id?: number; name: string;
    quantity: number; unit: string;
    receipt_unit?: string; conversion_factor?: number;
    price_per_unit: number; vat_rate?: number;
    is_new_ingredient?: boolean; match_confidence?: number;
    item_type?: string; uktzed_code?: string | null; is_excise?: boolean; excise_stamps?: string[];
    alcohol_volume_pct?: number | null; category?: string | null;
    batch_no?: string | null; production_date?: string | null; expiry_date?: string | null;
    received_temp_c?: number | null; quality_ok?: boolean | null; quality_notes?: string | null;
  }> };

  for (const item of items || []) {
    const code = item.uktzed_code;
    if (code && String(code).trim() && !normalizeUktzed(code)) {
      return res.status(400).json({ error: `«${item.name}»: код УКТЗЕД має містити 4, 6, 8 або 10 цифр`, field: "uktzed_code" });
    }
    for (const raw of item.excise_stamps || []) {
      if (!parseExciseStamp(raw)) return res.status(400).json({ error: `«${item.name}»: не схоже на акцизну марку — ${String(raw).slice(0, 40)}` });
    }
    if (!(Number(item.quantity) > 0)) return res.status(400).json({ error: `«${item.name}»: кількість має бути більше нуля` });
    if (!(Number(item.price_per_unit) >= 0)) return res.status(400).json({ error: `«${item.name}»: ціна не може бути від'ємною` });
  }

  const client = await db_.connect();
  try {
    await client.query("BEGIN");
    // Verify receipt belongs to caller's org; a posted receipt is changed only by storno.
    const { rows: [receipt] } = await client.query(
      `SELECT id, status FROM fb_stock_receipts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [receiptId, orgId]);
    if (!receipt) { await client.query("ROLLBACK"); return res.status(403).json({ error: "Forbidden" }); }
    if (receipt.status !== "draft") { await client.query("ROLLBACK"); return res.status(409).json({ error: "Проведену накладну змінити не можна — зробіть сторно" }); }

    const ids = (items || []).map(i => Number(i.ingredient_id)).filter(n => Number.isSafeInteger(n) && n > 0);
    const { rows: own } = await client.query(`SELECT id FROM fb_ingredients WHERE organization_id = $1 AND id = ANY($2::int[])`, [orgId, ids]);
    const ownIds = new Set(own.map((r: any) => Number(r.id)));

    await client.query(`DELETE FROM fb_stock_receipt_items WHERE receipt_id = $1`, [receiptId]);
    let total = 0;
    let vat = 0;
    for (const item of items || []) {
      const vatRate = item.vat_rate ?? 20;
      const conv = item.conversion_factor && item.conversion_factor > 0 ? item.conversion_factor : 1;
      const rcptUnit = item.receipt_unit || item.unit;
      const totalPrice = Math.round(Number(item.quantity) * Number(item.price_per_unit) * 100) / 100;
      const vatAmount = totalPrice * vatRate / (100 + vatRate);
      total += totalPrice;
      vat += vatAmount;

      const itemType = item.item_type === "product" ? "product" : "ingredient";
      let ingredientId: number | null = Number(item.ingredient_id) || null;
      if (ingredientId && !ownIds.has(ingredientId)) ingredientId = null; // never trust ids from the client or the AI
      const lineUktzed = normalizeUktzed(item.uktzed_code);
      const lineExcise = item.is_excise === true || isExciseUktzed(lineUktzed) || (item.excise_stamps?.length ?? 0) > 0;
      // Create the stock item on save. Goods for resale (cola, bottled wine) are stock items too:
      // a menu "товар" is sold from fb_ingredients via its ingredient link.
      if (!ingredientId && (item.is_new_ingredient || !item.ingredient_id)) {
        const { rows: [created] } = await client.query(
          `INSERT INTO fb_ingredients (organization_id, name, unit, cost_per_unit, is_excise, uktzed_code, alcohol_volume_pct, category)
           VALUES ($1,$2,$3,0,$4,$5,$6,$7) RETURNING id`,
          [orgId, item.name, normUnit(item.unit) || "кг", lineExcise, lineUktzed, item.alcohol_volume_pct ?? null,
           item.category || (lineExcise && /^220/.test(lineUktzed || "") ? "Алкоголь" : itemType === "product" ? "Товари" : null)]);
        ingredientId = created?.id ?? null;
      }

      await client.query(
        `INSERT INTO fb_stock_receipt_items
          (receipt_id, ingredient_id, name, quantity, unit, receipt_unit, conversion_factor,
           price_per_unit, total_price, vat_rate, vat_amount, is_new_ingredient, match_confidence, item_type,
           uktzed_code, is_excise, excise_stamps, batch_no, production_date, expiry_date, received_temp_c, quality_ok, quality_notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21,$22,$23)`,
        [receiptId, ingredientId, item.name, item.quantity, normUnit(item.unit), rcptUnit, conv,
         item.price_per_unit, totalPrice, vatRate, vatAmount, !!item.is_new_ingredient, item.match_confidence ?? null, itemType,
         lineUktzed, lineExcise, JSON.stringify((item.excise_stamps || []).map(raw => String(raw).trim()).filter(Boolean)),
         item.batch_no ? String(item.batch_no).slice(0, 100) : null, dateOrNull(item.production_date), dateOrNull(item.expiry_date),
         numOrNull(item.received_temp_c), item.quality_ok ?? null, item.quality_notes || null]);
    }
    await client.query(
      `UPDATE fb_stock_receipts SET total_amount = $1, vat_amount = $2, updated_at = NOW() WHERE id = $3 AND organization_id = $4`,
      [Math.round(total * 100) / 100, Math.round(vat * 100) / 100, receiptId, orgId]);
    await client.query("COMMIT");
    res.json({ success: true, total_amount: total, vat_amount: vat });
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

// Confirm receipt → stock, weighted average cost, batches, incoming-control journal, accounting.
router.post("/receipts/:id/confirm", async (req, res) => {
  const receiptId = parseInt(req.params.id);
  const orgId = org(req);
  const db_ = (db as any).$client;
  const acceptDeviations = req.body?.accept_deviations === true;
  const client = await db_.connect();
  let result: any;
  try {
    await client.query("BEGIN");
    // Row lock: a double click or two tabs cannot post the same receipt twice.
    const { rows: [receipt] } = await client.query(
      `SELECT * FROM fb_stock_receipts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [receiptId, orgId]);
    if (!receipt) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Not found" }); }
    if (receipt.status !== "draft") { await client.query("ROLLBACK"); return res.status(400).json({ error: receipt.status === "confirmed" ? "Already confirmed" : "Накладну скасовано" }); }

    const { rows: items } = await client.query(
      `SELECT sri.*, i.is_excise AS ing_is_excise, i.uktzed_code AS ing_uktzed, i.category AS ing_category,
              i.unit AS ing_unit, i.storage_temp_min, i.storage_temp_max, i.organization_id AS ing_org
         FROM fb_stock_receipt_items sri
         LEFT JOIN fb_ingredients i ON i.id = sri.ingredient_id AND i.organization_id = $2
        WHERE sri.receipt_id = $1 ORDER BY sri.id`, [receiptId, orgId]);

    // Alcohol/tobacco cannot be received without УКТЗЕД: the code travels to
    // every receipt (bottle, portion, cocktail) made from this stock.
    const missingCode = items.filter((item: any) => {
      const excise = item.is_excise === true || item.ing_is_excise === true || item.ing_category === "Алкоголь"
        || isExciseUktzed(normalizeUktzed(item.uktzed_code)) || isExciseUktzed(normalizeUktzed(item.ing_uktzed));
      return excise && !normalizeUktzed(item.uktzed_code) && !normalizeUktzed(item.ing_uktzed);
    });
    if (missingCode.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `Вкажіть код УКТЗЕД для акцизних позицій: ${missingCode.map((i: any) => `«${i.name}»`).join(", ")}`,
        code: "UKTZED_REQUIRED",
        items: missingCode.map((i: any) => ({ id: i.id, name: i.name })),
      });
    }

    // HACCP incoming control: expired goods are not accepted; temperature or quality
    // deviations need an explicit decision (accept_deviations) and go to the journal.
    const receiptDate = receipt.receipt_date ? new Date(receipt.receipt_date).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const incoming: IncomingCheck[] = items.map((item: any) => assessIncoming(item, receiptDate));
    const expired = incoming.filter(c => c.expired);
    if (expired.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `Прострочений товар не приймається: ${expired.map(c => `«${c.name}»`).join(", ")}. Поверніть постачальнику або виправте дату.`,
        code: "EXPIRED_GOODS", items: expired,
      });
    }
    const deviations = incoming.filter(c => c.deviation);
    if (deviations.length && !acceptDeviations) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: `Відхилення при прийманні: ${deviations.map(c => `«${c.name}» — ${c.problems.join(", ")}`).join("; ")}`,
        code: "INCOMING_DEVIATION", items: deviations,
      });
    }

    for (const item of items) {
      for (const raw of Array.isArray(item.excise_stamps) ? item.excise_stamps : []) {
        const parsed = parseExciseStamp(raw);
        if (!parsed) continue;
        const { rows: clash } = await client.query(
          `SELECT id, ingredient_id FROM fb_excise_stamps WHERE organization_id = $1 AND label = $2`, [orgId, parsed.label]);
        if (clash[0]?.ingredient_id && item.ingredient_id && Number(clash[0].ingredient_id) !== Number(item.ingredient_id)) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: `Марка ${parsed.label} вже облікована за іншим товаром. Перевірте «${item.name}».` });
        }
      }
    }
    const exciseSummary: { name: string; stamps: number; expected: number | null }[] = [];
    for (const item of items) {
      const lineCode = normalizeUktzed(item.uktzed_code);
      if (item.ingredient_id && item.ing_org && (lineCode || item.is_excise)) {
        await client.query(
          `UPDATE fb_ingredients SET
             uktzed_code = COALESCE(uktzed_code, $3),
             is_excise = is_excise OR $4,
             updated_at = NOW()
           WHERE id = $1 AND organization_id = $2`,
          [item.ingredient_id, orgId, lineCode, item.is_excise === true || isExciseUktzed(lineCode)]);
      }
      const stamps: string[] = Array.isArray(item.excise_stamps) ? item.excise_stamps : [];
      for (const raw of stamps) {
        const parsed = parseExciseStamp(raw);
        if (!parsed) continue;
        await upsertStamp(client, orgId, parsed, String(raw), { ingredientId: item.ingredient_id ?? null, receiptId, userId: uid(req) });
      }
      if (stamps.length || item.is_excise) {
        const conv = parseFloat(item.conversion_factor) > 0 ? parseFloat(item.conversion_factor) : 1;
        const bottles = ["шт", "пляш"].includes(String(item.receipt_unit || item.unit)) ? Math.round(parseFloat(item.quantity)) : null;
        exciseSummary.push({ name: item.name, stamps: stamps.length, expected: bottles ?? (conv > 1 ? Math.round(parseFloat(item.quantity)) : null) });
      }
    }

    const settings = await getCostingSettings(client, orgId);
    const vatPayer = isVatPayerOn(settings, receiptDate);
    const summary: any[] = [];
    let amountNet = 0, amountVat = 0;
    const touched: number[] = [];

    for (const item of items) {
      if (!item.ingredient_id || !item.ing_org) continue;
      // conversion_factor: скільки базових одиниць у 1 одиниці приходу
      const conv = parseFloat(item.conversion_factor) > 0 ? parseFloat(item.conversion_factor) : 1;
      let stockAdded = parseFloat(item.quantity) * conv;
      // Line unit differs from the stock unit (г vs кг) → convert.
      const toStock = convertQty(stockAdded, item.unit, item.ing_unit);
      if (toStock.ok) stockAdded = toStock.qty;
      const vatRate = Number(item.vat_rate ?? 20) || 0;
      const lineGross = parseFloat(item.price_per_unit) * parseFloat(item.quantity);
      const lineNet = vatPayer && vatRate > 0 ? lineGross / (1 + vatRate / 100) : lineGross;
      const costPerBaseUnit = stockAdded > 0 ? lineNet / stockAdded : receiptUnitCost(parseFloat(item.price_per_unit), conv, vatRate, vatPayer);

      // WAC (Weighted Average Cost / Метод середньозваженої собівартості — НП(С)БО 9 п.18)
      const { rows: [prev] } = await client.query(
        `SELECT current_stock, cost_per_unit FROM fb_ingredients WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [item.ingredient_id, orgId]);
      const prevStock = Math.max(0, parseFloat(prev?.current_stock ?? 0)); // a shortage (negative stock) carries no value
      const prevCost  = parseFloat(prev?.cost_per_unit  ?? 0);
      const newTotalStock = prevStock + stockAdded;
      const wacCost = newTotalStock > 0
        ? (prevStock * prevCost + stockAdded * costPerBaseUnit) / newTotalStock
        : costPerBaseUnit;

      await client.query(
        `UPDATE fb_ingredients SET current_stock = COALESCE(current_stock, 0) + $1, cost_per_unit = $2, updated_at = NOW()
          WHERE id = $3 AND organization_id = $4`,
        [stockAdded, Math.round(wacCost * 10000) / 10000, item.ingredient_id, orgId]);
      await client.query(`UPDATE fb_stock_receipt_items SET unit_cost = $1 WHERE id = $2`, [costPerBaseUnit, item.id]);
      await client.query(
        `INSERT INTO fb_stock_batches (organization_id, ingredient_id, receipt_id, receipt_item_id, batch_no, production_date, expiry_date,
           quantity_received, quantity_left, unit_cost, received_temp_c)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10)`,
        [orgId, item.ingredient_id, receiptId, item.id, item.batch_no, item.production_date, item.expiry_date,
         stockAdded, costPerBaseUnit, item.received_temp_c]);

      amountNet += lineNet;
      amountVat += lineGross - lineNet;
      touched.push(Number(item.ingredient_id));
      summary.push({
        ingredient_id: item.ingredient_id, name: item.name,
        stock_added: stockAdded, base_unit: item.ing_unit || item.unit,
        cost_per_unit: Math.round(costPerBaseUnit * 10000) / 10000, wac_cost: Math.round(wacCost * 10000) / 10000,
        line_amount: Math.round(lineNet * 100) / 100,
      });
    }

    await client.query(
      `UPDATE fb_stock_receipts SET status = 'confirmed', confirmed_at = NOW(), updated_at = NOW(), vat_payer = $3
        WHERE id = $1 AND organization_id = $2`, [receiptId, orgId, vatPayer]);

    await recordIncomingControl(client, orgId, receipt, incoming, uid(req), acceptDeviations);

    // Бухгалтерська проводка: Дт 281 Кт 631 (без ПДВ для платника ПДВ); Дт 644 Кт 631 — податковий кредит
    const supplier = receipt.notes || `накладна #${receiptId}`;
    const accEntryId = await postInventoryEntry(client, {
      orgId, dateStr: receiptDate, debitCode: "281", creditCode: "631",
      amount: Math.round(amountNet * 100) / 100,
      description: `Прихід товарів від постачальника: ${supplier}`, userId: uid(req),
    });
    if (vatPayer && amountVat >= 0.01) {
      await postInventoryEntry(client, {
        orgId, dateStr: receiptDate, debitCode: "644", creditCode: "631",
        amount: Math.round(amountVat * 100) / 100,
        description: `Податковий кредит з ПДВ: ${supplier}`, userId: uid(req),
      });
    }
    await client.query("COMMIT");
    result = { success: true, summary, acc_entry_id: accEntryId, excise: exciseSummary, vat_payer: vatPayer, touched };
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    return res.status(500).json({ error: e.message });
  }
  client.release();
  // New prices → tech-card costs; new stock → automatic stop list.
  let stopList: any = null;
  try {
    await recalcForIngredients(db_, orgId, result.touched);
    stopList = await refreshAutoStopList(db_, orgId);
  } catch { /* costs are recalculated again on the next change */ }
  delete result.touched;
  res.json({ ...result, stop_list: stopList });
});

// Cancel (storno) confirmed receipt → reverse stock changes
router.post("/receipts/:id/cancel", async (req, res) => {
  const receiptId = parseInt(req.params.id);
  const orgId = org(req);
  const db_ = (db as any).$client;
  const client = await db_.connect();
  let out: any;
  try {
    await client.query("BEGIN");
    const { rows: [receipt] } = await client.query(
      `SELECT * FROM fb_stock_receipts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [receiptId, orgId]);
    if (!receipt) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Not found" }); }
    if (receipt.status === "cancelled") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already cancelled" }); }
    if (receipt.status === "draft") {
      // For drafts: just mark cancelled, no stock to reverse
      await client.query(`UPDATE fb_stock_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND organization_id = $2`, [receiptId, orgId]);
      await client.query("COMMIT");
      client.release();
      return res.json({ success: true, reversed: [] });
    }

    // For confirmed: reverse what this receipt added (its batches), keep shortages visible.
    const { rows: batches } = await client.query(
      `SELECT b.*, i.name FROM fb_stock_batches b JOIN fb_ingredients i ON i.id = b.ingredient_id
        WHERE b.organization_id = $1 AND b.receipt_id = $2`, [orgId, receiptId]);
    const { rows: items } = await client.query(`SELECT * FROM fb_stock_receipt_items WHERE receipt_id = $1`, [receiptId]);
    const reversed: any[] = [];
    let totalNet = 0;
    const touched: number[] = [];
    const vatPayer = receipt.vat_payer === true;
    const fromBatches = new Set(batches.map((b: any) => Number(b.receipt_item_id)));
    for (const b of batches) {
      const qty = parseFloat(b.quantity_received);
      await client.query(
        `UPDATE fb_ingredients SET current_stock = COALESCE(current_stock, 0) - $1, updated_at = NOW() WHERE id = $2 AND organization_id = $3`,
        [qty, b.ingredient_id, orgId]);
      await client.query(`UPDATE fb_stock_batches SET quantity_left = 0, status = 'cancelled' WHERE id = $1`, [b.id]);
      totalNet += qty * parseFloat(b.unit_cost || 0);
      touched.push(Number(b.ingredient_id));
      reversed.push({ ingredient_id: b.ingredient_id, name: b.name, stock_removed: qty });
    }
    // Receipts posted before batches existed.
    for (const item of items) {
      if (!item.ingredient_id || fromBatches.has(Number(item.id))) continue;
      if (item.item_type === "product" && !item.unit_cost) continue; // legacy: products were never stocked
      const conv = parseFloat(item.conversion_factor) > 0 ? parseFloat(item.conversion_factor) : 1;
      const qty = parseFloat(item.quantity) * conv;
      await client.query(
        `UPDATE fb_ingredients SET current_stock = COALESCE(current_stock, 0) - $1, updated_at = NOW() WHERE id = $2 AND organization_id = $3`,
        [qty, item.ingredient_id, orgId]);
      totalNet += parseFloat(item.price_per_unit) * parseFloat(item.quantity) / (vatPayer ? 1 + (Number(item.vat_rate) || 0) / 100 : 1);
      touched.push(Number(item.ingredient_id));
      reversed.push({ ingredient_id: item.ingredient_id, name: item.name, stock_removed: qty });
    }

    await client.query(`UPDATE fb_stock_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND organization_id = $2`, [receiptId, orgId]);

    // Reverse accounting entry: Дт 631 → Кт 281 (сторно)
    const receiptDate = receipt.receipt_date ? new Date(receipt.receipt_date).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    if (totalNet > 0) {
      await postInventoryEntry(client, {
        orgId, dateStr: receiptDate, debitCode: "631", creditCode: "281",
        amount: Math.round(totalNet * 100) / 100,
        description: `Сторно приходу: ${receipt.notes || `накладна #${receiptId}`}`, userId: uid(req),
      });
    }
    if (vatPayer && Number(receipt.vat_amount) > 0) {
      await postInventoryEntry(client, {
        orgId, dateStr: receiptDate, debitCode: "631", creditCode: "644",
        amount: Math.round(Number(receipt.vat_amount) * 100) / 100,
        description: `Сторно податкового кредиту: ${receipt.notes || `накладна #${receiptId}`}`, userId: uid(req),
      });
    }
    await client.query("COMMIT");
    out = { success: true, reversed, total_reversed: Math.round(totalNet * 100) / 100, touched };
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    return res.status(500).json({ error: e.message });
  }
  client.release();
  try { await recalcForIngredients(db_, orgId, out.touched); await refreshAutoStopList(db_, orgId); } catch { /* best effort */ }
  delete out.touched;
  res.json(out);
});

// ─── Fuzzy ingredient matching helper ────────────────────────────────────────
function ingredientFuzzyScore(name1: string, name2: string): number {
  const normalize = (s: string) =>
    s.toLowerCase()
      .replace(/[^а-яёіїєa-z0-9\s]/gi, " ")
      .split(/\s+/)
      .filter(w => w.length > 1);
  const w1 = normalize(name1);
  const w2 = normalize(name2);
  if (!w1.length || !w2.length) return 0;
  let matches = 0;
  for (const a of w1) {
    for (const b of w2) {
      if (a === b) { matches++; break; }
      const pfxLen = Math.min(4, Math.min(a.length, b.length));
      if (pfxLen >= 3 && a.slice(0, pfxLen) === b.slice(0, pfxLen)) { matches++; break; }
    }
  }
  return Math.round((matches / Math.max(w1.length, w2.length)) * 100);
}

function findSimilarIngredients(name: string, existing: any[], topN = 4, minScore = 35) {
  return existing
    .map(i => ({ id: i.id, name: i.name, unit: i.unit, score: ingredientFuzzyScore(name, i.name) }))
    .filter(i => i.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);
}

// ─── AI Invoice Scanner ────────────────────────────────────────────────────
function invoiceSystemPrompt(suppliersList: string, ingredientsList: string, extra = "") {
  return `Ти система розпізнавання накладних для ресторану/кафе в Україні.
Витягни з документу такі дані і поверни ТІЛЬКИ валідний JSON без markdown:
{
  "receipt_no": "номер накладної або null",
  "receipt_date": "YYYY-MM-DD або null",
  "supplier_name": "назва постачальника або null",
  "supplier_edrpou": "ЄДРПОУ або null",
  "total_amount": число або null,
  "items": [
    {
      "name": "назва товару як в документі",
      "quantity": число,
      "unit": "одиниця виміру в базових одиницях (кг/л/шт/пляш/упак)",
      "price_per_unit": ЦІНА З ПДВ за одиницю (колонка 'Ціна з ПДВ' або 'Ціна з вкл. ПДВ') — НЕ 'Ціна без ПДВ'. Якщо в документі лише одна колонка ціни — брати її. Якщо є обидві — обов'язково брати ту що з ПДВ (більша).
      "total_price": загальна сума З ПДВ (колонка 'Сума з ПДВ' або 'Разом з ПДВ') — НЕ 'Сума без ПДВ',
      "vat_rate": ставка ПДВ у % (20 якщо не вказано, 0 для звільнених),
      "pack_info": "опис упаковки якщо є, напр. '6×2л' або '10×900г', інакше null",
      "item_type": "ingredient або product",
      "uktzed_code": "код УКТЗЕД (УКТ ЗЕД) з колонки накладної/ТТН, лише цифри, або null",
      "is_excise": true якщо це алкоголь або тютюн (підакцизний товар), інакше false,
      "alcohol_volume_pct": міцність у % якщо вказана, інакше null,
      "receipt_unit": "одиниця накладної",
      "conversion_factor": число базових одиниць в 1 одиниці накладної,
      "batch_no": "номер партії або null",
      "production_date": "YYYY-MM-DD або null",
      "expiry_date": "YYYY-MM-DD або null"
    }
  ]
}

КРИТИЧНО: У накладних з колонками 'Ціна без ПДВ' та 'Ціна з ПДВ' — ЗАВЖДИ використовувати 'Ціна з ПДВ' як price_per_unit. Собівартість в ресторані розраховується з урахуванням ПДВ.

КРИТИЧНО ВАЖЛИВО — упаковки та одиниці:
- quantity — кількість ЯК У НАКЛАДНІЙ (в одиницях накладної: шт, упак, ящ, кг…); price_per_unit — ціна саме за цю одиницю накладної.
- receipt_unit — одиниця накладної; unit — базова одиниця складу (кг / л / шт / пляш);
- conversion_factor — скільки базових одиниць в 1 одиниці накладної (НЕ перемножуй quantity сам).
Приклади:
- "ВОДА 2Л - 6", кількість 5, ціна 180 → quantity=5, receipt_unit="упак", unit="л", conversion_factor=12, price_per_unit=180, pack_info="6×2л"
- "МОЛОКО 900Г 10ШТ", кількість 10 шт → quantity=10, receipt_unit="шт", unit="л", conversion_factor=0.9, pack_info="10×900г"
- "БОРОШНО 2КГ", кількість 10 шт → quantity=10, receipt_unit="шт", unit="кг", conversion_factor=2
- "КОЛА 0.33Л", кількість 99 пляш → quantity=99, receipt_unit="пляш", unit="пляш", conversion_factor=1
- "КАРТОПЛЯ", 25 кг → quantity=25, receipt_unit="кг", unit="кг", conversion_factor=1
- "ЯЙЦЕ", 14 шт → quantity=14, receipt_unit="шт", unit="шт", conversion_factor=1
Рідкі продукти (вода, молоко, сік, олія, кефір) → unit="л"; сипучі/тверді з вагою в назві → "кг"; штучні → "шт"/"пляш".
Якщо в документі (ТТН, посвідчення якості) є номер партії, дата виготовлення або «вжити до» — додай batch_no, production_date, expiry_date (YYYY-MM-DD), інакше null.

ВИЗНАЧЕННЯ ТИПУ (item_type):
- "ingredient" — сировина для кухні: молоко, борошно, олія, м'ясо, овочі, фрукти, спеції, вода у великих обсягах, алкоголь для коктейлів (горілка, ром, лікер), сиропи, соуси. Все що йде у рецептури і списується частково.
- "product" — готовий товар для продажу штучно: Cola 0.33л, пляшковий алкоголь у роздріб (вино 0.75л, пиво 0.5л), пакована вода для продажу (0.5л, 1л), готові снеки, цукерки, жуйки, контейнери, стакани. Все що продається "як є" без розбивки.
Правило: якщо порційна упаковка ≤ 0.5л (напій) або ≤ 500г (їжа) — зазвичай товар. Якщо велика тара (1.25л, 1л, 5л, 10кг мішок) без пак. форми — зазвичай інгредієнт. При сумніві — ingredient.

Знайди постачальника з цього списку (id|name):
${suppliersList || "список порожній"}

Для кожного товару знайди найближчий збіг з цього списку інгредієнтів (id|name|unit):
${ingredientsList || "список порожній"}

Додай до кожного item: 
- "ingredient_id": id з списку або null якщо не знайдено
- "match_confidence": від 0 до 100 (впевненість у збігу)
- "is_new_ingredient": true якщо ingredient_id = null
- "supplier_id": id постачальника або null` + (extra ? `\n\n${extra}` : "");
}

async function scanContext(orgId: number) {
  const existingIngredients = (await db.execute(sql`
    SELECT id, name, unit FROM fb_ingredients WHERE organization_id = ${orgId} AND is_active = true ORDER BY name
  `)).rows as any[];
  const existingSuppliers = (await db.execute(sql`
    SELECT id, name, edrpou FROM fb_suppliers WHERE organization_id = ${orgId} AND is_active = true ORDER BY name
  `)).rows as any[];
  return {
    existingIngredients, existingSuppliers,
    ingredientsList: existingIngredients.map((i: any) => `${i.id}|${i.name}|${i.unit}`).join("\n"),
    suppliersList: existingSuppliers.map((s: any) => `${s.id}|${s.name}`).join("\n"),
  };
}

/** Validates AI ids against the venue's own lists, adds suggestions, never creates anything. */
function processParsedInvoice(parsed: any, ctx: Awaited<ReturnType<typeof scanContext>>) {
  const ingIds = new Set(ctx.existingIngredients.map((i: any) => Number(i.id)));
  const processedItems: any[] = [];
  for (const raw of Array.isArray(parsed?.items) ? parsed.items : []) {
    const item = normalizeAiReceiptLine({ ...raw });
    item.uktzed_code = normalizeUktzed(item.uktzed_code);
    item.is_excise = item.is_excise === true || isExciseUktzed(item.uktzed_code);
    if (item.ingredient_id && !ingIds.has(Number(item.ingredient_id))) item.ingredient_id = null;
    const isNew = !item.ingredient_id;
    if (isNew) {
      item.ingredient_id = null;
      item.is_new_ingredient = true;
      item.match_confidence = 0;
      // Find similar existing ingredients for the user to choose from
      const suggestions = findSimilarIngredients(item.name || "", ctx.existingIngredients);
      item.suggestions = suggestions;
      // If top suggestion is very confident (≥80%), pre-select it but mark as "suggested"
      if (suggestions.length > 0 && suggestions[0].score >= 80) {
        item.suggested_ingredient_id = suggestions[0].id;
        item.suggested_ingredient_name = suggestions[0].name;
      }
    } else {
      item.is_new_ingredient = false;
      item.suggestions = [];
    }
    processedItems.push(item);
  }
  // Find matched supplier — bidirectional fuzzy + EDRPOU exact
  const supIds = new Set(ctx.existingSuppliers.map((s: any) => Number(s.id)));
  let matchedSupplierId = parsed?.supplier_id && supIds.has(Number(parsed.supplier_id)) ? Number(parsed.supplier_id) : null;
  if (!matchedSupplierId && parsed?.supplier_edrpou) {
    matchedSupplierId = ctx.existingSuppliers.find((s: any) => s.edrpou && s.edrpou === String(parsed.supplier_edrpou))?.id ?? null;
  }
  if (!matchedSupplierId && parsed?.supplier_name) {
    const pName = String(parsed.supplier_name).toLowerCase().trim();
    const match = ctx.existingSuppliers.find((s: any) => {
      const sName = s.name.toLowerCase().trim();
      return sName.includes(pName) || pName.includes(sName) || pName.split(" ").some((w: string) => w.length > 3 && sName.includes(w));
    });
    if (match) matchedSupplierId = match.id;
  }
  return {
    parsed: { ...parsed, items: processedItems, supplier_id: matchedSupplierId },
    new_ingredients_count: processedItems.filter((i: any) => i.is_new_ingredient).length,
  };
}

async function runInvoiceAi(orgId: number, userContent: any, extra = "", maxTokens = 8000) {
  const ctx = await scanContext(orgId);
  const completion = await openai.chat.completions.create({
    model: "gpt-4.1",
    max_completion_tokens: maxTokens,
    messages: [
      { role: "system", content: invoiceSystemPrompt(ctx.suppliersList, ctx.ingredientsList, extra) },
      { role: "user", content: userContent },
    ],
  });
  const raw = completion.choices[0].message.content || "";
  let parsed: any = null;
  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw);
  } catch {
    return { error: "AI не зміг розпізнати документ", raw };
  }
  return processParsedInvoice(parsed, ctx);
}

router.post("/receipts/ai-scan", async (req, res) => {
  try {
    const { text, image_base64, image_mime } = req.body;
    if (!text && !image_base64) return res.status(400).json({ error: "text or image_base64 required" });
    const userContent = image_base64
      ? [
          { type: "image_url", image_url: { url: `data:${image_mime || "image/jpeg"};base64,${image_base64}` } },
          { type: "text", text: "Розпізнай цю накладну (видаткову накладну, товарно-транспортну накладну або рахунок-фактуру) і витягни всі дані." },
        ]
      : text;
    const out: any = await runInvoiceAi(org(req), userContent);
    if (out.error) return res.status(422).json(out);
    res.json(out);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Завантаження накладної файлом: PDF, Excel (.xlsx), CSV, XML (M.E.Doc, Вчасно, ТТН) ──
router.post("/receipts/import-file", async (req, res) => {
  try {
    const { file_base64, filename, mime } = req.body as { file_base64?: string; filename?: string; mime?: string };
    if (!file_base64 || !filename) return res.status(400).json({ error: "file_base64 and filename required" });
    const buf = Buffer.from(file_base64, "base64");
    if (!buf.length || buf.length > 10 * 1024 * 1024) return res.status(400).json({ error: "Файл порожній або більший за 10 МБ" });
    const ext = String(filename).toLowerCase().split(".").pop() || "";
    const kind = detectInvoiceFile(ext, mime, buf);
    let userContent: any;
    let extra = "";
    if (kind === "pdf") {
      userContent = [
        { type: "file", file: { filename: String(filename).slice(0, 120), file_data: `data:application/pdf;base64,${file_base64}` } },
        { type: "text", text: "Розпізнай цю накладну (PDF) і витягни всі дані." },
      ];
    } else if (kind === "image") {
      userContent = [
        { type: "image_url", image_url: { url: `data:${mime || "image/jpeg"};base64,${file_base64}` } },
        { type: "text", text: "Розпізнай цю накладну і витягни всі дані." },
      ];
    } else if (kind === "xlsx") {
      const rows = readXlsxRows(buf);
      if (!rows.length) return res.status(422).json({ error: "У файлі Excel не знайдено даних" });
      userContent = rows.slice(0, 400).map(r => r.join(" | ")).join("\n");
      extra = "Документ — таблиця Excel (рядки, колонки розділені « | »). Знайди шапку з назвами колонок і рядки товарів.";
    } else if (kind === "csv" || kind === "xml") {
      const textBody = decodeText(buf);
      userContent = kind === "xml" ? compactXml(textBody).slice(0, 120_000) : textBody.slice(0, 120_000);
      extra = kind === "xml"
        ? "Документ — XML електронної накладної (M.E.Doc, Вчасно, Paperless, податкова накладна J1201x або ТТН). Теги RXXXXG… — рядки таблиці: назва, УКТЗЕД, одиниця, кількість, ціна без ПДВ. Якщо ціна без ПДВ — додай ПДВ за ставкою рядка."
        : "Документ — CSV/текст з накладною. Визнач розділювач і колонки.";
    } else if (ext === "xls") {
      return res.status(415).json({ error: "Старий формат .xls не підтримується — збережіть файл як .xlsx або .csv" });
    } else {
      return res.status(415).json({ error: "Підтримуються фото, PDF, Excel (.xlsx), CSV та XML" });
    }
    const out: any = await runInvoiceAi(org(req), userContent, extra);
    if (out.error) return res.status(422).json(out);
    res.json({ ...out, source: kind });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── AI голосовий парсинг: накладна з голосу ────────────────────────────────
// Те саме, що й сканування: нічого не створює до збереження накладної людиною.
router.post("/receipts/ai-voice-receipt", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  try {
    const extra = `Текст отримано через голосовий ввід (можуть бути помилки розпізнавання). Якщо дата не названа — сьогодні: ${new Date().toISOString().split("T")[0]}. Ціни можуть бути не названі — тоді price_per_unit = 0.`;
    const out: any = await runInvoiceAi(org(req), text, extra, 3000);
    if (out.error) return res.status(422).json({ error: "Не вдалося розпізнати", raw: out.raw });
    res.json(out);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── AI голосовий парсинг: ТЕХНОЛОГІЧНА КАРТА з голосу ─────────────────────
router.post("/recipes/ai-voice-recipe", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  try {
    const orgId = org(req);
    const existingIngredients = (await db.execute(sql`
      SELECT id, name, unit, cost_per_unit FROM fb_ingredients WHERE organization_id = ${orgId} AND is_active = true ORDER BY name
    `)).rows as any[];
    const ingredientsList = existingIngredients.map((i: any) => `${i.id}|${i.name}|${i.unit}`).join("\n");

    const systemPrompt = `Ти система голосового створення технологічних карт для ресторану в Україні.
Текст отримано через голосовий ввід (можуть бути помилки розпізнавання мови). Витягни дані про страву та поверни ТІЛЬКИ валідний JSON:
{
  "name": "назва страви",
  "yield_quantity": число,
  "yield_unit": "пор|кг|г|л|шт",
  "prep_time_min": число,
  "cook_time_min": число,
  "technology": "технологія приготування або null",
  "notes": "примітки або null",
  "items": [
    {
      "ingredient_id": число або null,
      "name": "назва інгредієнту",
      "gross_quantity": число,
      "net_quantity": число,
      "unit": "кг|г|л|мл|шт|пор|пач|упак",
      "loss_pct": число від 0 до 100
    }
  ]
}
Правила:
- yield_unit: "пор" якщо не вказано
- prep_time_min: час підготовки/нарізки (якщо не вказано — 15)
- cook_time_min: час термічної обробки (якщо не вказано — 30)
- gross_quantity: вага з урахуванням відходів (якщо loss_pct=0, то gross=net)
- net_quantity: чиста вага після обробки
- loss_pct: % відходів (цибуля ~10%, картопля ~25%, риба ~40%, зелень ~5%, стандарт ~0)
- Одиниці: г/кг (тверді), мл/л (рідкі), шт (штучні)
- Якщо вказано "200 грам" → gross_quantity=0.200, unit="кг"
- Якщо вказано "200г" або "200 г" → gross_quantity=0.200, unit="кг"
- Якщо вказано "2 штуки" → gross_quantity=2, unit="шт"
Інгредієнти бази (id|name|unit):\n${ingredientsList || "—"}
Зіставляй ingredient_id де можливо (нечутливо до регістру, часткове співпадіння назви).`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1",
      max_completion_tokens: 2000,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: text }]
    });
    const raw = completion.choices[0].message.content || "";
    let parsed: any;
    try { const m = raw.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : raw); }
    catch { return res.status(422).json({ error: "Не вдалося розпізнати — спробуйте ще раз", raw }); }

    // Enrich items with ingredient data (fuzzy match if no id)
    const enrichedItems = (parsed.items || []).map((item: any) => {
      let ing = item.ingredient_id
        ? existingIngredients.find((i: any) => i.id === item.ingredient_id)
        : null;
      if (!ing && item.name) {
        const nameLower = (item.name || "").toLowerCase();
        ing = existingIngredients.find((i: any) =>
          i.name.toLowerCase().includes(nameLower.slice(0, 5)) ||
          nameLower.includes(i.name.toLowerCase().slice(0, 5))
        );
      }
      const gross = parseFloat(item.gross_quantity) || 0;
      const lossPct = parseFloat(item.loss_pct) || 0;
      const net = item.net_quantity ? parseFloat(item.net_quantity) : +(gross * (1 - lossPct / 100)).toFixed(4);
      return {
        ingredient_id: (ing?.id || item.ingredient_id || "").toString(),
        name: item.name || ing?.name || "",
        gross_quantity: gross,
        net_quantity: net,
        unit: item.unit || ing?.unit || "кг",
        loss_pct: lossPct,
        cost_per_unit: ing?.cost_per_unit || 0,
        is_new_ingredient: !ing,
      };
    });

    res.json({ parsed: { ...parsed, items: enrichedItems } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── AI голосовий парсинг: СПИСАННЯ з голосу ────────────────────────────────
router.post("/ai-voice-writeoff", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  try {
    const orgId = org(req);
    const existingIngredients = (await db.execute(sql`
      SELECT id, name, unit, current_stock FROM fb_ingredients WHERE organization_id = ${orgId} AND is_active = true ORDER BY name
    `)).rows as any[];
    const ingredientsList = existingIngredients.map((i: any) => `${i.id}|${i.name}|${i.unit}`).join("\n");

    const systemPrompt = `Ти система голосового вводу актів списання для ресторану в Україні.
Текст отримано через голосовий ввід, можуть бути помилки. Визнач причину списання, дату та позиції.
Поверни ТІЛЬКИ JSON:
{
  "reason": "production|staff_meal|tasting|spoilage|expired|damage|other",
  "writeoff_date": "YYYY-MM-DD",
  "notes": "пояснення/коментар або null",
  "items": [{"ingredient_id": число або null, "name": "назва", "quantity": число, "unit": "кг/г/л/мл/шт/пляш"}]
}
Причини: production=виробниче списання, staff_meal=харчування штату, tasting=пропрацювання/дегустація, spoilage=псування, expired=прострочення, damage=пошкодження/бій, other=інше.
Сьогодні: ${new Date().toISOString().split("T")[0]}
Інгредієнти (id|name|unit):\n${ingredientsList || "—"}
Знайди ingredient_id де можливо.`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1",
      max_completion_tokens: 1000,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: text }]
    });
    const raw = completion.choices[0].message.content || "";
    let parsed: any;
    try { const m = raw.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : raw); }
    catch { return res.status(422).json({ error: "Не вдалося розпізнати", raw }); }

    // Enrich items: only ids of this venue; otherwise the best fuzzy match, never a 5-letter prefix guess.
    const enrichedItems = (parsed.items || []).map((item: any) => {
      let ing = item.ingredient_id ? existingIngredients.find((i: any) => Number(i.id) === Number(item.ingredient_id)) : null;
      let confidence = ing ? 100 : 0;
      if (!ing && item.name) {
        const best = findSimilarIngredients(item.name, existingIngredients, 3, 50);
        if (best[0]) { ing = existingIngredients.find((i: any) => i.id === best[0].id); confidence = best[0].score; }
      }
      const unit = normUnit(item.unit) || ing?.unit || "кг";
      const inStock = ing ? convertQty(Number(item.quantity) || 0, unit, ing.unit) : null;
      return {
        ...item,
        ingredient_id: ing?.id || "",
        ingredient_name: ing?.name || null,
        match_confidence: confidence,
        unit,
        stock_unit: ing?.unit || null,
        quantity_in_stock_unit: inStock?.ok ? Math.round(inStock.qty * 10000) / 10000 : null,
        current_stock: ing?.current_stock || 0,
      };
    });
    res.json({ parsed: { ...parsed, items: enrichedItems } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /ai-voice-transfer — парсить голосовий текст для переміщення
router.post("/ai-voice-transfer", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  try {
    const orgId = org(req);
    const existingIngredients = (await db.execute(sql`
      SELECT id, name, unit, current_stock FROM fb_ingredients WHERE organization_id = ${orgId} AND is_active = true ORDER BY name
    `)).rows as any[];
    const ingredientsList = existingIngredients.map((i: any) => `${i.id}|${i.name}|${i.unit}`).join("\n");

    const systemPrompt = `Ти система голосового вводу для переміщення товарів між складами ресторану в Україні.
Текст отримано через голосовий ввід, можуть бути помилки. Визнач звідки, куди та позиції для переміщення.
Поверни ТІЛЬКИ JSON:
{
  "from_location": "назва складу-джерела або null",
  "to_location": "назва складу-призначення або null",
  "notes": "примітка або null",
  "items": [{"ingredient_id": число або null, "name": "назва", "quantity": число, "unit": "кг/г/л/мл/шт/пляш"}]
}
Сьогодні: ${new Date().toISOString().split("T")[0]}
Інгредієнти (id|name|unit):\n${ingredientsList || "—"}
Знайди ingredient_id де можливо.`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1-mini",
      max_completion_tokens: 1000,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: text }]
    });
    const raw = completion.choices[0].message.content || "";
    let parsed: any;
    try { const m = raw.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : raw); }
    catch { return res.status(422).json({ error: "Не вдалося розпізнати", raw }); }

    const enrichedItems = (parsed.items || []).map((item: any) => {
      const ing = item.ingredient_id
        ? existingIngredients.find((i: any) => i.id === item.ingredient_id)
        : existingIngredients.find((i: any) => i.name.toLowerCase().includes((item.name || "").toLowerCase().slice(0, 5)));
      return {
        ...item,
        ingredient_id: ing?.id || item.ingredient_id || "",
        unit: item.unit || ing?.unit || "кг",
      };
    });
    res.json({ parsed: { ...parsed, items: enrichedItems } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// WRITE-OFFS — Списання
// ═══════════════════════════════════════════════════════════════════════════

router.get("/writeoffs", async (req, res) => {
  try {
    const { status } = req.query;
    const statusVal = status || null;
    const result = await db.execute(sql`
      SELECT w.*, COUNT(wi.id) AS item_count
      FROM fb_stock_writeoffs w
      LEFT JOIN fb_stock_writeoff_items wi ON wi.writeoff_id = w.id
      WHERE w.organization_id = ${org(req)}
        AND (${statusVal}::text IS NULL OR w.status = ${statusVal})
      GROUP BY w.id
      ORDER BY w.writeoff_date DESC, w.created_at DESC
    `);
    res.json({ writeoffs: result.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/writeoffs/:id", async (req, res) => {
  try {
    const [writeoff] = (await db.execute(sql`
      SELECT * FROM fb_stock_writeoffs WHERE id = ${parseInt(req.params.id)} AND organization_id = ${org(req)}
    `)).rows as any[];
    if (!writeoff) return res.status(404).json({ error: "Not found" });

    const items = (await db.execute(sql`
      SELECT wi.*, i.name AS ingredient_name, i.unit AS ingredient_unit, i.current_stock
      FROM fb_stock_writeoff_items wi
      JOIN fb_ingredients i ON i.id = wi.ingredient_id
      WHERE wi.writeoff_id = ${parseInt(req.params.id)}
    `)).rows;

    res.json({ writeoff, items });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

const WASTE_REASONS = new Set(["spoilage", "expired", "damage"]);
/** Дт 947 «Нестачі і втрати від псування цінностей» for spoilage/expiry/breakage, otherwise Дт 902/949. */
function writeoffDebit(reason: string): string {
  const r = (reason || "").toLowerCase();
  if (WASTE_REASONS.has(r) || /псув|брак|нестач|простроч|бій|waste/.test(r)) return "947";
  if (r === "staff_meal") return "949"; // харчування персоналу — інші операційні витрати
  return "902";
}

router.post("/writeoffs", async (req, res) => {
  const orgId = org(req);
  const db_ = (db as any).$client;
  const { writeoff_date, reason, notes, notes_detail, items, responsible_name, commission, photo } = req.body;
  if (!items?.length) return res.status(400).json({ error: "items required" });
  if (reason === "auto_sale") return res.status(400).json({ error: "Автосписання продажів створює каса" });
  if (photo && (typeof photo !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(photo) || photo.length > 1_500_000)) {
    return res.status(400).json({ error: "Фото має бути JPEG/PNG до 1 МБ" });
  }
  const client = await db_.connect();
  try {
    await client.query("BEGIN");
    const { rows: [writeoff] } = await client.query(
      `INSERT INTO fb_stock_writeoffs (organization_id, writeoff_date, reason, notes, notes_detail, created_by, responsible_name, commission, photo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [orgId, writeoff_date || new Date().toISOString().split("T")[0], reason || "spoilage", notes || null, notes_detail || null, uid(req),
       responsible_name || null, commission || null, photo || null]);
    let total = 0;
    for (const item of items) {
      // Scope ingredient lookup to caller's org to prevent cross-tenant writes
      const { rows: [ing] } = await client.query(
        `SELECT id, unit, cost_per_unit FROM fb_ingredients WHERE id = $1 AND organization_id = $2`, [item.ingredient_id, orgId]);
      if (!ing) throw Object.assign(new Error("Інгредієнт не знайдено"), { status: 400 });
      const inputQty = Number(item.quantity);
      if (!(inputQty > 0)) throw Object.assign(new Error("Кількість має бути більше нуля"), { status: 400 });
      // «500 г» of an ingredient kept in кг is 0.5 кг.
      const inputUnit = normUnit(item.unit) || ing.unit;
      const conv = convertQty(inputQty, inputUnit, ing.unit);
      if (!conv.ok) throw Object.assign(new Error(`Одиниця «${item.unit}» не переводиться в «${ing.unit}»`), { status: 400 });
      const costPerUnit = parseFloat(ing.cost_per_unit || "0");
      const totalCost = conv.qty * costPerUnit;
      total += totalCost;
      await client.query(
        `INSERT INTO fb_stock_writeoff_items (writeoff_id, ingredient_id, quantity, unit, cost_per_unit, total_cost, notes, input_quantity, input_unit)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [writeoff.id, ing.id, conv.qty, ing.unit, costPerUnit, Math.round(totalCost * 100) / 100, item.notes || null, inputQty, inputUnit]);
    }
    await client.query(`UPDATE fb_stock_writeoffs SET total_amount = $1 WHERE id = $2`, [Math.round(total * 100) / 100, writeoff.id]);
    await client.query("COMMIT");
    res.json({ writeoff: { ...writeoff, total_amount: total } });
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

router.post("/writeoffs/:id/confirm", async (req, res) => {
  const writeoffId = parseInt(req.params.id);
  const orgId = org(req);
  const db_ = (db as any).$client;
  const client = await db_.connect();
  let out: any;
  try {
    await client.query("BEGIN");
    const { rows: [wo] } = await client.query(
      `SELECT * FROM fb_stock_writeoffs WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [writeoffId, orgId]);
    if (!wo) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Not found" }); }
    if (wo.status === "confirmed" || wo.reason === "auto_sale") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already confirmed" }); }

    const { rows: items } = await client.query(`
      SELECT wi.*, i.cost_per_unit AS current_cost, i.name AS ingredient_name, i.unit AS ingredient_unit
      FROM fb_stock_writeoff_items wi
      JOIN fb_ingredients i ON i.id = wi.ingredient_id AND i.organization_id = $2
      WHERE wi.writeoff_id = $1
    `, [writeoffId, orgId]);

    let totalCost = 0;
    const shortages: any[] = [];
    const touched: number[] = [];
    for (const item of items) {
      // Drafts saved before unit conversion existed may carry «г» for a «кг» item.
      const conv = convertQty(parseFloat(item.quantity), item.unit, item.ingredient_unit);
      const qty = conv.qty;
      const cpu = parseFloat(item.current_cost ?? 0);
      totalCost += qty * cpu;
      await client.query(
        `UPDATE fb_stock_writeoff_items SET quantity = $1, unit = $2, cost_per_unit = $3, total_cost = $4 WHERE id = $5`,
        [qty, item.ingredient_unit, cpu, Math.round(qty * cpu * 100) / 100, item.id]);
      const after = await takeStock(client, orgId, Number(item.ingredient_id), qty);
      touched.push(Number(item.ingredient_id));
      if (after && after.stock < 0) shortages.push({ ingredient_id: item.ingredient_id, name: after.name, stock: after.stock });
    }

    await client.query(
      `UPDATE fb_stock_writeoffs SET status = 'confirmed', confirmed_at = NOW(), total_amount = $3 WHERE id = $1 AND organization_id = $2`,
      [writeoffId, orgId, Math.round(totalCost * 100) / 100]);

    const reason = String(wo.reason || wo.writeoff_type || "");
    const debitCode = writeoffDebit(reason);
    const writeoffDate = wo.writeoff_date ? new Date(wo.writeoff_date).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const accEntryId = await postInventoryEntry(client, {
      orgId, dateStr: writeoffDate,
      debitCode, creditCode: "281",
      amount: Math.round(totalCost * 100) / 100,
      description: `Списання: ${wo.reason || wo.notes || `акт #${writeoffId}`}`,
      userId: uid(req),
    });

    // HACCP: spoiled / expired goods go to the disposal journal.
    if (debitCode === "947") {
      await addLog(client, orgId, {
        journal: "writeoff", title: `Акт списання #${writeoffId}`, refType: "writeoff", refId: writeoffId, day: writeoffDate,
        data: {
          reason, notes: wo.notes_detail || wo.notes, responsible: wo.responsible_name, commission: wo.commission,
          items: items.map((i: any) => ({ name: i.ingredient_name, quantity: Number(i.quantity), unit: i.unit })),
          total_cost: Math.round(totalCost * 100) / 100,
        },
        status: "ok", userId: uid(req), userName: await userName(client, uid(req)),
      });
    }
    await client.query("COMMIT");
    out = { success: true, total_cost: Math.round(totalCost * 100) / 100, acc_entry_id: accEntryId, debit_account: debitCode, shortages, touched };
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    return res.status(500).json({ error: e.message });
  }
  client.release();
  try { await refreshAutoStopList(db_, orgId); } catch { /* best effort */ }
  delete out.touched;
  res.json(out);
});

// ═══════════════════════════════════════════════════════════════════════════
// STOCK LEVELS — Залишки + попередження
// ═══════════════════════════════════════════════════════════════════════════

router.get("/stock-levels", async (req, res) => {
  try {
    const result = await db.execute(sql`
      SELECT
        i.*,
        s.name AS supplier_name,
        CASE
          WHEN i.current_stock = 0 THEN 'critical'
          WHEN i.current_stock <= i.min_stock THEN 'low'
          WHEN i.current_stock <= i.min_stock * 1.5 THEN 'warning'
          ELSE 'ok'
        END AS stock_status,
        ROUND(i.current_stock * i.cost_per_unit, 2) AS stock_value
      FROM fb_ingredients i
      LEFT JOIN fb_suppliers s ON s.id = i.supplier_id
      WHERE i.organization_id = ${org(req)} AND i.is_active = true
      ORDER BY
        CASE WHEN i.current_stock = 0 THEN 0
             WHEN i.current_stock <= i.min_stock THEN 1
             ELSE 2 END,
        i.name
    `);

    const summary = (await db.execute(sql`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE current_stock = 0) AS critical,
        COUNT(*) FILTER (WHERE current_stock > 0 AND current_stock <= min_stock) AS low,
        ROUND(SUM(current_stock * cost_per_unit), 2) AS total_value
      FROM fb_ingredients
      WHERE organization_id = ${org(req)} AND is_active = true
    `)).rows[0];

    res.json({ ingredients: result.rows, summary });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// ANALYTICS — F&B Аналітика складу та продажів
// ═══════════════════════════════════════════════════════════════════════════

router.get("/analytics", async (req, res) => {
  try {
    const orgId = org(req);
    const days = Math.min(parseInt(String(req.query.days || "30")), 365);
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().split("T")[0]; // YYYY-MM-DD

    // 1. Food Cost по тех.картах (recipe cards linked to menu items)
    const foodCostRows = (await db.execute(sql`
      SELECT
        rc.id,
        rc.name,
        COALESCE(fi.price, 0)::numeric            AS selling_price,
        COALESCE(rc.cost_per_portion, 0)::numeric AS cost_per_portion,
        CASE
          WHEN COALESCE(fi.price, 0) > 0
          THEN ROUND(COALESCE(rc.cost_per_portion, 0) / fi.price::numeric * 100, 1)
          ELSE 0
        END                                        AS food_cost_pct,
        CASE
          WHEN COALESCE(fi.price, 0) > 0
          THEN ROUND(fi.price::numeric - COALESCE(rc.cost_per_portion, 0), 2)
          ELSE 0
        END                                        AS margin_uah
      FROM fb_recipe_cards rc
      LEFT JOIN fb_items fi ON fi.id = rc.menu_item_id
      WHERE rc.organization_id = ${orgId} AND rc.is_active = true
      ORDER BY food_cost_pct DESC NULLS LAST
      LIMIT 50
    `)).rows;

    // 2. Рух складу по днях — окремі запити, серія дат будується в JS
    const recDays = (await db.execute(sql`
      SELECT receipt_date::date::text AS d, COUNT(*) AS cnt,
             COALESCE(SUM(total_amount), 0)::numeric AS amt
      FROM fb_stock_receipts
      WHERE organization_id = ${orgId} AND status = 'confirmed'
        AND receipt_date >= ${cutoffStr}::date
      GROUP BY receipt_date::date
    `)).rows as any[];

    const wofDays = (await db.execute(sql`
      SELECT created_at::date::text AS d, COUNT(*) AS cnt,
             COALESCE(SUM(total_amount), 0)::numeric AS amt
      FROM fb_stock_writeoffs
      WHERE organization_id = ${orgId} AND status = 'confirmed'
        AND created_at >= ${cutoffStr}::date
      GROUP BY created_at::date
    `)).rows as any[];

    // Build full date series in JavaScript
    const recMap = Object.fromEntries(recDays.map((r: any) => [r.d, r]));
    const wofMap = Object.fromEntries(wofDays.map((w: any) => [w.d, w]));
    const movementRows: any[] = [];
    const startDate = new Date(cutoffStr + "T00:00:00Z");
    const endDate   = new Date();
    for (const d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = d.toISOString().split("T")[0];
      movementRows.push({
        date: key,
        receipts_count:  Number(recMap[key]?.cnt ?? 0),
        receipts_amount: Number(recMap[key]?.amt ?? 0),
        writeoffs_count:  Number(wofMap[key]?.cnt ?? 0),
        writeoffs_amount: Number(wofMap[key]?.amt ?? 0),
      });
    }

    // 3. Відходи по причинах
    const wasteByReason = (await db.execute(sql`
      SELECT
        reason,
        COUNT(*) AS cnt,
        ROUND(SUM(total_amount)::numeric, 2) AS total_cost
      FROM fb_stock_writeoffs
      WHERE organization_id = ${orgId} AND status = 'confirmed'
        AND created_at >= ${cutoffStr}::date
      GROUP BY reason
      ORDER BY total_cost DESC
    `)).rows;

    // 4. Топ-10 інгредієнтів за вартістю запасу
    const topStockValue = (await db.execute(sql`
      SELECT
        name, unit, category,
        current_stock::numeric,
        cost_per_unit::numeric,
        ROUND(current_stock::numeric * cost_per_unit::numeric, 2) AS stock_value
      FROM fb_ingredients
      WHERE organization_id = ${orgId} AND is_active = true AND current_stock > 0
      ORDER BY stock_value DESC
      LIMIT 10
    `)).rows;

    // 5. Топ-10 інгредієнтів за споживанням (з накладних)
    const topUsage = (await db.execute(sql`
      SELECT
        i.name,
        i.unit,
        ROUND(SUM(sri.quantity)::numeric, 2) AS total_received,
        ROUND(SUM(sri.total_price)::numeric, 2) AS total_cost
      FROM fb_stock_receipt_items sri
      JOIN fb_stock_receipts sr ON sr.id = sri.receipt_id
      JOIN fb_ingredients i ON i.id = sri.ingredient_id
      WHERE sr.organization_id = ${orgId} AND sr.status = 'confirmed'
        AND sr.receipt_date >= ${cutoffStr}::date
      GROUP BY i.id, i.name, i.unit
      ORDER BY total_cost DESC
      LIMIT 10
    `)).rows;

    // 6. KPI summary
    const kpi = (await db.execute(sql`
      SELECT
        (SELECT ROUND(SUM(total_amount)::numeric, 2) FROM fb_stock_receipts
         WHERE organization_id = ${orgId} AND status = 'confirmed'
           AND receipt_date >= ${cutoffStr}::date
        ) AS total_purchased,
        (SELECT ROUND(SUM(total_amount)::numeric, 2) FROM fb_stock_writeoffs
         WHERE organization_id = ${orgId} AND status = 'confirmed'
           AND created_at >= ${cutoffStr}::date
        ) AS total_waste,
        (SELECT COUNT(*) FROM fb_ingredients
         WHERE organization_id = ${orgId} AND is_active = true) AS ingredients_total,
        (SELECT ROUND(SUM(current_stock::numeric * cost_per_unit::numeric), 2)
         FROM fb_ingredients
         WHERE organization_id = ${orgId} AND is_active = true) AS stock_total_value,
        (SELECT ROUND(AVG(food_cost_pct), 1) FROM (
          SELECT CASE WHEN fi.price::numeric > 0
                      THEN rc.cost_per_portion::numeric / fi.price::numeric * 100
                      ELSE 0 END AS food_cost_pct
          FROM fb_recipe_cards rc
          LEFT JOIN fb_items fi ON fi.id = rc.menu_item_id
          WHERE rc.organization_id = ${orgId} AND rc.is_active = true
            AND fi.price::numeric > 0 AND rc.cost_per_portion IS NOT NULL
        ) sub) AS avg_food_cost_pct
    `)).rows[0];

    res.json({
      kpi,
      food_cost_by_dish: foodCostRows,
      stock_movement: movementRows,
      waste_by_reason: wasteByReason,
      top_stock_value: topStockValue,
      top_usage: topUsage,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// AI — Alcohol tax classification helper
// ═══════════════════════════════════════════════════════════════════════════
router.post("/ai/classify-alcohol", async (req, res) => {
  try {
    const { name, volume_pct, volume_ml } = req.body;
    if (!name) return res.status(400).json({ error: "name required" });

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1",
      max_completion_tokens: 500,
      messages: [
        {
          role: "system",
          content: `Ти експерт з акцизного оподаткування алкогольних напоїв в Україні (Податковий кодекс України, ст. 215).
Визнач тип напою та ставку акцизного збору. Поверни ТІЛЬКИ JSON без markdown:
{
  "product_type": "тип (пиво/вино_тихе/вино_ігристе/сидр/міцні_напої/інше)",
  "uktzed_code": "код УКТЗЕД",
  "excise_rate_uah": ставка акцизу в гривнях на літр або на літр 100% спирту,
  "excise_unit": "одиниця (л / л_100_спирту)",
  "excise_per_portion_uah": розрахунок акцизу на порцію якщо відомий обʼєм,
  "vat_rate": 20,
  "note": "коротке пояснення ставки"
}`
        },
        {
          role: "user",
          content: `Напій: "${name}", міцність: ${volume_pct || "невідома"}%, обʼєм порції: ${volume_ml || "невідомо"} мл. Визнач акцизну ставку за ПКУ.`
        }
      ]
    });

    const raw = completion.choices[0].message.content || "";
    try {
      const match = raw.match(/\{[\s\S]*\}/);
      const result = JSON.parse(match ? match[0] : raw);
      res.json(result);
    } catch {
      res.status(422).json({ error: "AI не зміг класифікувати", raw });
    }
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// F&B COSTING REPORT
// ═══════════════════════════════════════════════════════════════════════════

router.get("/costing-report", requireAuth, async (req, res) => {
  try {
    const orgId = org(req);
    const days  = Math.min(365, Math.max(1, parseInt(String(req.query.days || "30"))));
    const cutoffStr = (() => { const d = new Date(); d.setDate(d.getDate() - days); return d.toISOString().split("T")[0]; })();
    const db_ = (db as any).$client;

    // 1. Per-item sales data + cost_price
    const items = await db_.query(`
      SELECT
        fi.id                                                   AS item_id,
        fi.name,
        fc.name                                                 AS category_name,
        COALESCE(fi.price, 0)::numeric                         AS selling_price,
        COALESCE(fi.cost_price, 0)::numeric                    AS cost_price,
        CASE WHEN COALESCE(fi.price,0) > 0 AND COALESCE(fi.cost_price,0) > 0
             THEN ROUND((fi.cost_price / fi.price) * 100, 1)
             ELSE NULL END                                      AS food_cost_pct,
        CASE WHEN COALESCE(fi.price,0) > 0 AND COALESCE(fi.cost_price,0) > 0
             THEN ROUND(((fi.price - fi.cost_price) / fi.price) * 100, 1)
             ELSE NULL END                                      AS margin_pct,
        COALESCE(SUM(oi.quantity), 0)::int                     AS qty_sold,
        COALESCE(SUM(oi.total_price), 0)::numeric              AS revenue,
        COALESCE(SUM(oi.quantity * fi.cost_price), 0)::numeric AS theoretical_cost
      FROM fb_items fi
      LEFT JOIN fb_categories fc ON fc.id = fi.category_id
      LEFT JOIN fb_order_items oi ON oi.item_id = fi.id
        AND oi.organization_id = $1
        AND oi.created_at >= $2::date
      WHERE fi.organization_id = $1
      GROUP BY fi.id, fi.name, fc.name, fi.price, fi.cost_price
      ORDER BY revenue DESC
    `, [orgId, cutoffStr]);

    // 2. Totals
    const totals = await db_.query(`
      SELECT
        COALESCE(SUM(oi.total_price), 0)::numeric              AS total_revenue,
        COALESCE(SUM(oi.quantity * fi.cost_price), 0)::numeric AS total_theoretical_cost,
        CASE WHEN COALESCE(SUM(oi.total_price),0) > 0
             THEN ROUND(SUM(oi.quantity * COALESCE(fi.cost_price,0)) / SUM(oi.total_price) * 100, 1)
             ELSE NULL END                                      AS overall_food_cost_pct
      FROM fb_order_items oi
      JOIN fb_items fi ON fi.id = oi.item_id AND fi.organization_id = $1
      WHERE oi.organization_id = $1 AND oi.created_at >= $2::date
    `, [orgId, cutoffStr]);

    // 3. By category
    const byCategory = await db_.query(`
      SELECT
        COALESCE(fc.name, 'Без категорії')                     AS category_name,
        COUNT(DISTINCT fi.id)::int                             AS item_count,
        COALESCE(SUM(oi.quantity), 0)::int                     AS qty_sold,
        COALESCE(SUM(oi.total_price), 0)::numeric              AS revenue,
        COALESCE(SUM(oi.quantity * fi.cost_price), 0)::numeric AS theoretical_cost,
        CASE WHEN COALESCE(SUM(oi.total_price),0) > 0
             THEN ROUND(SUM(oi.quantity * COALESCE(fi.cost_price,0)) / SUM(oi.total_price) * 100, 1)
             ELSE NULL END                                      AS food_cost_pct,
        CASE WHEN COALESCE(SUM(oi.total_price),0) > 0
             THEN ROUND(AVG((fi.price - COALESCE(fi.cost_price,0)) / NULLIF(fi.price,0)) * 100, 1)
             ELSE NULL END                                      AS avg_margin_pct
      FROM fb_items fi
      LEFT JOIN fb_categories fc ON fc.id = fi.category_id
      LEFT JOIN fb_order_items oi ON oi.item_id = fi.id
        AND oi.organization_id = $1
        AND oi.created_at >= $2::date
      WHERE fi.organization_id = $1
      GROUP BY fc.name
      ORDER BY revenue DESC
    `, [orgId, cutoffStr]);

    // 4. Actual writeoffs cost in period
    const writeoffs = await db_.query(`
      SELECT COALESCE(SUM(total_amount), 0)::numeric AS actual_waste_cost
      FROM fb_stock_writeoffs
      WHERE organization_id = $1 AND writeoff_date >= $2::date
    `, [orgId, cutoffStr]);

    res.json({
      period: { days, from: cutoffStr },
      totals: {
        ...totals.rows[0],
        actual_waste_cost: writeoffs.rows[0]?.actual_waste_cost ?? 0,
      },
      items: items.rows,
      byCategory: byCategory.rows,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// INVENTORY — Інвентаризація
// ═══════════════════════════════════════════════════════════════════════════

async function ensureInventoryTables(db_: any) {
  await db_.query(`
    CREATE TABLE IF NOT EXISTS fb_inventory_sessions (
      id               SERIAL PRIMARY KEY,
      organization_id  INT NOT NULL,
      name             TEXT NOT NULL,
      date             DATE NOT NULL DEFAULT CURRENT_DATE,
      status           TEXT NOT NULL DEFAULT 'draft',
      notes            TEXT,
      variance_total   NUMERIC(12,2) DEFAULT 0,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at     TIMESTAMPTZ
    )
  `);
  await db_.query(`
    CREATE TABLE IF NOT EXISTS fb_inventory_lines (
      id              SERIAL PRIMARY KEY,
      session_id      INT NOT NULL REFERENCES fb_inventory_sessions(id) ON DELETE CASCADE,
      ingredient_id   INT NOT NULL REFERENCES fb_ingredients(id) ON DELETE CASCADE,
      system_qty      NUMERIC(12,4) NOT NULL DEFAULT 0,
      actual_qty      NUMERIC(12,4),
      cost_per_unit   NUMERIC(12,4) NOT NULL DEFAULT 0,
      UNIQUE (session_id, ingredient_id)
    )
  `);
}

router.get("/inventory", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    await ensureInventoryTables(db_);
    const r = await db_.query(`
      SELECT s.*,
        COUNT(l.id)::int AS line_count,
        COUNT(CASE WHEN l.actual_qty IS NOT NULL THEN 1 END)::int AS counted_count
      FROM fb_inventory_sessions s
      LEFT JOIN fb_inventory_lines l ON l.session_id = s.id
      WHERE s.organization_id = $1
      GROUP BY s.id
      ORDER BY s.created_at DESC
      LIMIT 50
    `, [orgId]);
    res.json({ sessions: r.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/inventory", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    await ensureInventoryTables(db_);
    const { name, date, notes } = req.body;
    if (!name) return res.status(400).json({ error: "Вкажіть назву" });

    const sr = await db_.query(`
      INSERT INTO fb_inventory_sessions (organization_id, name, date, notes)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [orgId, name, date || new Date().toISOString().slice(0, 10), notes || null]);
    const session = sr.rows[0];

    const ings = await db_.query(`
      SELECT id, current_stock, cost_per_unit FROM fb_ingredients
      WHERE organization_id = $1 AND is_active = TRUE ORDER BY name
    `, [orgId]);

    if (ings.rows.length > 0) {
      const vals = ings.rows.map((i: any, idx: number) =>
        `(${session.id}, ${i.id}, ${parseFloat(i.current_stock) || 0}, ${parseFloat(i.cost_per_unit) || 0})`
      ).join(",");
      await db_.query(`INSERT INTO fb_inventory_lines (session_id, ingredient_id, system_qty, cost_per_unit) VALUES ${vals} ON CONFLICT DO NOTHING`);
    }

    res.json({ ok: true, session });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/inventory/:id", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const { id } = req.params;
    const sr = await db_.query(`SELECT * FROM fb_inventory_sessions WHERE id=$1 AND organization_id=$2`, [id, orgId]);
    if (!sr.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    const lr = await db_.query(`
      SELECT l.*, i.name AS ingredient_name, i.unit, i.category
      FROM fb_inventory_lines l
      JOIN fb_ingredients i ON i.id = l.ingredient_id
      WHERE l.session_id = $1
      ORDER BY i.category NULLS LAST, i.name
    `, [id]);
    res.json({ session: sr.rows[0], lines: lr.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/inventory/:id", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const { id } = req.params;
    const { name, notes, date } = req.body;
    await db_.query(`
      UPDATE fb_inventory_sessions SET
        name = COALESCE($1, name),
        notes = COALESCE($2, notes),
        date = COALESCE($3, date)
      WHERE id = $4 AND organization_id = $5
    `, [name || null, notes ?? null, date || null, id, orgId]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.put("/inventory/:id/lines", requireAuth, async (req: any, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const sessionId = req.params.id;
    const { lines } = req.body;
    if (!Array.isArray(lines)) return res.status(400).json({ error: "lines array required" });
    // Verify the inventory session belongs to caller's org before updating lines
    const sessionCheck = await db_.query(
      `SELECT id FROM fb_inventory_sessions WHERE id = $1 AND organization_id = $2 LIMIT 1`,
      [sessionId, orgId],
    );
    if (!sessionCheck.rows.length) return res.status(403).json({ error: "Forbidden" });
    for (const l of lines) {
      if (l.id) {
        await db_.query(
          `UPDATE fb_inventory_lines SET actual_qty = $1 WHERE id = $2 AND session_id = $3`,
          [l.actual_qty !== "" && l.actual_qty !== null ? parseFloat(l.actual_qty) : null, l.id, sessionId],
        );
      }
    }
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/inventory/:id/complete", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const { id } = req.params;

    const sr = await db_.query(`SELECT * FROM fb_inventory_sessions WHERE id=$1 AND organization_id=$2`, [id, orgId]);
    if (!sr.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    if (sr.rows[0].status === "completed") return res.status(400).json({ error: "Вже завершено" });
    const session = sr.rows[0];

    // Намагаємось joinити fb_ingredients (основна таблиця), fallback на fb_warehouse_ingredients
    let lr: any;
    try {
      lr = await db_.query(`
        SELECT l.*, i.name, i.cost_per_unit FROM fb_inventory_lines l
        JOIN fb_ingredients i ON i.id = l.ingredient_id
        WHERE l.session_id = $1 AND l.actual_qty IS NOT NULL
      `, [id]);
    } catch {
      lr = await db_.query(`
        SELECT l.*, i.name FROM fb_inventory_lines l
        JOIN fb_warehouse_ingredients i ON i.id = l.ingredient_id
        WHERE l.session_id = $1 AND l.actual_qty IS NOT NULL
      `, [id]);
    }

    let varTot = 0;
    let surplusTotal = 0, shortageTotal = 0;
    const accEntryIds: number[] = [];
    const invDate = new Date().toISOString().slice(0, 10);

    for (const line of lr.rows) {
      const actualQty  = parseFloat(line.actual_qty);
      const systemQty  = parseFloat(line.system_qty ?? 0);
      const cpu        = parseFloat(line.cost_per_unit ?? line.cost_per_unit ?? 0);
      const variance   = actualQty - systemQty;
      const varValue   = variance * cpu;

      // Оновлюємо залишок
      try {
        await db_.query(`UPDATE fb_ingredients SET current_stock=$1, updated_at=NOW() WHERE id=$2 AND organization_id=$3`,
          [actualQty, line.ingredient_id, orgId]);
        if (variance < 0) await consumeBatches(db_, orgId, Number(line.ingredient_id), -variance);
      } catch {
        await db_.query(`UPDATE fb_warehouse_ingredients SET current_stock=$1 WHERE id=$2`,
          [actualQty, line.ingredient_id]);
      }

      varTot += Math.abs(varValue);

      if (Math.abs(varValue) < 0.01) continue;

      // Бухгалтерська проводка за результатами інвентаризації (НП(С)БО 9 п.27-28)
      if (variance > 0) {
        // Надлишок: Дт 281 → Кт 719 «Інші операційні доходи»
        surplusTotal += varValue;
        const eid = await postInventoryEntry(db_, {
          orgId, dateStr: invDate,
          debitCode: "281", creditCode: "719",
          amount: Math.round(varValue * 100) / 100,
          description: `Надлишок при інвентаризації: ${line.name} (+${variance.toFixed(3)} ${session.name})`,
          userId: uid(req),
        });
        if (eid) accEntryIds.push(eid);
      } else {
        // Нестача: Дт 947 «Нестача та втрати від псування» → Кт 281
        shortageTotal += Math.abs(varValue);
        const eid = await postInventoryEntry(db_, {
          orgId, dateStr: invDate,
          debitCode: "947", creditCode: "281",
          amount: Math.round(Math.abs(varValue) * 100) / 100,
          description: `Нестача при інвентаризації: ${line.name} (${variance.toFixed(3)} ${session.name})`,
          userId: uid(req),
        });
        if (eid) accEntryIds.push(eid);
      }
    }

    await db_.query(`
      UPDATE fb_inventory_sessions SET status='completed', completed_at=NOW(), variance_total=$1 WHERE id=$2
    `, [Math.round(varTot * 100) / 100, id]);
    await refreshAutoStopList(db_, orgId).catch(() => null);

    res.json({
      ok: true, updated: lr.rows.length,
      variance_total: Math.round(varTot * 100) / 100,
      surplus_total: Math.round(surplusTotal * 100) / 100,
      shortage_total: Math.round(shortageTotal * 100) / 100,
      acc_entry_ids: accEntryIds,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── AI Voice Inventory ────────────────────────────────────────────────────────
// Парсить вільний голосовий текст і повертає фактичні залишки для рядків інвентаризації
router.post("/ai-voice-inventory", async (req, res) => {
  const { text, session_id } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  if (!session_id) return res.status(400).json({ error: "session_id required" });
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;

    // Перевіряємо що сесія належить організації
    const sr = await db_.query(
      `SELECT id, status FROM fb_inventory_sessions WHERE id=$1 AND organization_id=$2`,
      [session_id, orgId]
    );
    if (!sr.rows[0]) return res.status(404).json({ error: "Сесію не знайдено" });
    if (sr.rows[0].status === "completed") return res.status(400).json({ error: "Інвентаризацію вже проведено" });

    // Завантажуємо рядки сесії з назвами інгредієнтів
    const lr = await db_.query(`
      SELECT l.id AS line_id, l.system_qty, l.actual_qty,
             i.name AS ingredient_name, i.unit
      FROM fb_inventory_lines l
      JOIN fb_ingredients i ON i.id = l.ingredient_id
      WHERE l.session_id = $1
      ORDER BY i.name
    `, [session_id]);
    const lines = lr.rows;

    // Формуємо список для промпту
    const linesList = lines
      .map((l: any) => `${l.line_id}|${l.ingredient_name}|${l.unit}|по системі: ${parseFloat(l.system_qty||0).toFixed(3)}`)
      .join("\n");

    const systemPrompt = `Ти система голосового вводу для інвентаризації ресторану в Україні.
Менеджер диктує фактичні залишки товарів на складі. Розпізнай кожну позицію та її кількість.
Текст може містити помилки розпізнавання (схожі за звуком слова, суржик).
Сьогодні: ${new Date().toISOString().split("T")[0]}

Список рядків інвентаризації (line_id|назва|одиниця|системний залишок):
${linesList || "—"}

Поверни ТІЛЬКИ JSON масив знайдених позицій:
[
  {"line_id": число, "ingredient_name": "назва", "actual_qty": число, "unit": "одиниця", "confidence": "high|medium|low"}
]

Правила:
- Включай тільки ті позиції, для яких чітко названа кількість
- Конвертуй одиниці якщо потрібно (250г = 0.25кг)
- Якщо назва нечітка — шукай найближчу з переліку
- Не вигадуй позиції яких немає у списку
- confidence: high = чітко розпізнано, medium = з припущенням, low = неточно`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1-mini",
      max_completion_tokens: 1500,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: text }
      ]
    });

    const raw = completion.choices[0].message.content || "";
    let parsed: any[];
    try {
      const m = raw.match(/\[[\s\S]*\]/);
      parsed = JSON.parse(m ? m[0] : raw);
      if (!Array.isArray(parsed)) throw new Error("not array");
    } catch {
      return res.status(422).json({ error: "Не вдалося розпізнати відповідь AI", raw });
    }

    // Фільтруємо тільки валідні line_id з нашої сесії
    const validLineIds = new Set(lines.map((l: any) => l.line_id));
    const enriched = parsed
      .filter((item: any) => item.line_id && validLineIds.has(item.line_id) && item.actual_qty >= 0)
      .map((item: any) => {
        const line = lines.find((l: any) => l.line_id === item.line_id);
        return {
          line_id: item.line_id,
          ingredient_name: line?.ingredient_name || item.ingredient_name,
          actual_qty: Number(item.actual_qty),
          unit: line?.unit || item.unit,
          system_qty: line ? parseFloat(line.system_qty || 0) : 0,
          confidence: item.confidence || "medium",
        };
      });

    res.json({ items: enriched, raw_transcript: text });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/inventory/:id", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const { id } = req.params;
    const sr = await db_.query(`SELECT status FROM fb_inventory_sessions WHERE id=$1 AND organization_id=$2`, [id, orgId]);
    if (!sr.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    if (sr.rows[0].status === "completed") return res.status(400).json({ error: "Не можна видалити завершену інвентаризацію" });
    await db_.query(`DELETE FROM fb_inventory_sessions WHERE id=$1 AND organization_id=$2`, [id, orgId]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// WAREHOUSES / СКЛАДИ  |  TRANSFERS / ПЕРЕМІЩЕННЯ  |  PACKAGING / ФАСУВАННЯ
// ═══════════════════════════════════════════════════════════════════════════

async function ensureWarehouseTables(client: any) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS fb_warehouses (
      id SERIAL PRIMARY KEY,
      organization_id INT NOT NULL,
      name VARCHAR(100) NOT NULL,
      address TEXT,
      notes TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS warehouse_id INT REFERENCES fb_warehouses(id) ON DELETE SET NULL`).catch(() => {});
  await client.query(`
    CREATE TABLE IF NOT EXISTS fb_transfers (
      id SERIAL PRIMARY KEY,
      organization_id INT NOT NULL,
      from_location VARCHAR(150),
      to_location VARCHAR(150),
      transfer_date DATE NOT NULL DEFAULT CURRENT_DATE,
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      notes TEXT,
      total_amount NUMERIC(12,2) DEFAULT 0,
      created_by INT,
      confirmed_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS fb_transfer_items (
      id SERIAL PRIMARY KEY,
      transfer_id INT NOT NULL REFERENCES fb_transfers(id) ON DELETE CASCADE,
      ingredient_id INT REFERENCES fb_ingredients(id),
      name VARCHAR(255) NOT NULL,
      quantity NUMERIC(12,3) NOT NULL,
      unit VARCHAR(20) NOT NULL DEFAULT 'кг',
      cost_per_unit NUMERIC(10,4) DEFAULT 0,
      total_cost NUMERIC(12,2) DEFAULT 0
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS fb_packaging (
      id SERIAL PRIMARY KEY,
      organization_id INT NOT NULL,
      name VARCHAR(100) NOT NULL,
      unit VARCHAR(20) NOT NULL DEFAULT 'шт',
      quantity NUMERIC(12,3) DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
}

// ─── Склади ───────────────────────────────────────────────────────────────────
router.get("/warehouses-list", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const r = await db_.query(
      `SELECT * FROM fb_warehouses WHERE organization_id=$1 ORDER BY name`, [org(req)]
    );
    res.json({ warehouses: r.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/warehouses-list", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const { name, address, notes } = req.body;
    if (!name) return res.status(400).json({ error: "Назва обов'язкова" });
    const r = await db_.query(
      `INSERT INTO fb_warehouses (organization_id, name, address, notes) VALUES ($1,$2,$3,$4) RETURNING *`,
      [org(req), name, address || null, notes || null]
    );
    res.json({ warehouse: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/warehouses-list/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const { name, address, notes, is_active } = req.body;
    await db_.query(
      `UPDATE fb_warehouses SET
         name=COALESCE($1,name), address=COALESCE($2,address),
         notes=COALESCE($3,notes), is_active=COALESCE($4,is_active)
       WHERE id=$5 AND organization_id=$6`,
      [name ?? null, address ?? null, notes ?? null, is_active ?? null, req.params.id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/warehouses-list/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await db_.query(
      `DELETE FROM fb_warehouses WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// GET /warehouses-list/:id/ingredients — інгредієнти складу
router.get("/warehouses-list/:id/ingredients", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const whId = parseInt(req.params.id);
    const wh = await db_.query(`SELECT * FROM fb_warehouses WHERE id=$1 AND organization_id=$2`, [whId, org(req)]);
    if (!wh.rows[0]) return res.status(404).json({ error: "Склад не знайдено" });
    const ings = await db_.query(
      `SELECT id, name, unit, category, current_stock, min_stock, cost_per_unit, warehouse_id
       FROM fb_ingredients WHERE organization_id=$1 AND is_active=TRUE AND warehouse_id=$2 ORDER BY name`,
      [org(req), whId]
    );
    res.json({ warehouse: wh.rows[0], ingredients: ings.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /warehouses-list/:id/assign — прив'язати інгредієнт до складу
router.post("/warehouses-list/:id/assign", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const whId = parseInt(req.params.id);
    const { ingredient_id } = req.body;
    if (!ingredient_id) return res.status(400).json({ error: "ingredient_id required" });
    await db_.query(
      `UPDATE fb_ingredients SET warehouse_id=$1 WHERE id=$2 AND organization_id=$3`,
      [whId, ingredient_id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// DELETE /warehouses-list/:id/assign/:ingId — відв'язати інгредієнт від складу
router.delete("/warehouses-list/:id/assign/:ingId", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await db_.query(
      `UPDATE fb_ingredients SET warehouse_id=NULL WHERE id=$1 AND organization_id=$2`,
      [req.params.ingId, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Переміщення ─────────────────────────────────────────────────────────────
router.get("/transfers", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const r = await db_.query(`
      SELECT t.*, COUNT(ti.id)::int AS item_count
      FROM fb_transfers t
      LEFT JOIN fb_transfer_items ti ON ti.transfer_id = t.id
      WHERE t.organization_id = $1
      GROUP BY t.id
      ORDER BY t.transfer_date DESC, t.created_at DESC
    `, [org(req)]);
    res.json({ transfers: r.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/transfers/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const r = await db_.query(
      `SELECT * FROM fb_transfers WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    const items = await db_.query(`
      SELECT ti.*, i.name AS ingredient_name
      FROM fb_transfer_items ti
      LEFT JOIN fb_ingredients i ON i.id = ti.ingredient_id
      WHERE ti.transfer_id=$1
    `, [req.params.id]);
    res.json({ transfer: r.rows[0], items: items.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/transfers", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const { from_location, to_location, transfer_date, notes, items } = req.body;
    if (!items?.length) return res.status(400).json({ error: "Потрібні позиції" });
    const tr = await db_.query(
      `INSERT INTO fb_transfers (organization_id, from_location, to_location, transfer_date, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [org(req), from_location || null, to_location || null,
       transfer_date || new Date().toISOString().slice(0,10), notes || null, uid(req)]
    );
    const transfer = tr.rows[0];
    let total = 0;
    for (const item of items) {
      const totalCost = (parseFloat(item.quantity) || 0) * (parseFloat(item.cost_per_unit) || 0);
      total += totalCost;
      await db_.query(
        `INSERT INTO fb_transfer_items (transfer_id, ingredient_id, name, quantity, unit, cost_per_unit, total_cost)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [transfer.id, item.ingredient_id || null, item.name,
         item.quantity, item.unit || 'кг', item.cost_per_unit || 0, totalCost]
      );
    }
    await db_.query(`UPDATE fb_transfers SET total_amount=$1 WHERE id=$2`, [total, transfer.id]);
    res.json({ transfer: { ...transfer, total_amount: total } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/transfers/:id/confirm", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const tr = await db_.query(
      `SELECT * FROM fb_transfers WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    if (!tr.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    if (tr.rows[0].status === "confirmed") return res.status(400).json({ error: "Вже підтверджено" });
    await db_.query(
      `UPDATE fb_transfers SET status='confirmed', confirmed_at=NOW() WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/transfers/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const tr = await db_.query(
      `SELECT status FROM fb_transfers WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    if (!tr.rows[0]) return res.status(404).json({ error: "Не знайдено" });
    if (tr.rows[0].status === "confirmed") return res.status(400).json({ error: "Не можна видалити підтверджене переміщення" });
    await db_.query(`DELETE FROM fb_transfers WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Фасування ────────────────────────────────────────────────────────────────
router.get("/packaging", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const r = await db_.query(
      `SELECT * FROM fb_packaging WHERE organization_id=$1 ORDER BY name`, [org(req)]
    );
    res.json({ packaging: r.rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/packaging", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await ensureWarehouseTables(db_);
    const { name, unit, quantity } = req.body;
    if (!name) return res.status(400).json({ error: "Назва обов'язкова" });
    const r = await db_.query(
      `INSERT INTO fb_packaging (organization_id, name, unit, quantity) VALUES ($1,$2,$3,$4) RETURNING *`,
      [org(req), name, unit || 'шт', quantity || 0]
    );
    res.json({ packaging: r.rows[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.patch("/packaging/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const { name, unit, quantity } = req.body;
    await db_.query(
      `UPDATE fb_packaging SET
         name=COALESCE($1,name), unit=COALESCE($2,unit), quantity=COALESCE($3,quantity)
       WHERE id=$4 AND organization_id=$5`,
      [name ?? null, unit ?? null, quantity ?? null, req.params.id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.delete("/packaging/:id", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    await db_.query(
      `DELETE FROM fb_packaging WHERE id=$1 AND organization_id=$2`, [req.params.id, org(req)]
    );
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Звіт за рухом ────────────────────────────────────────────────────────────
router.get("/movement-report", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const orgId = org(req);
    const from = (req.query.from as string) || new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const to = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const receipts = await db_.query(`
      SELECT ri.ingredient_id,
             COALESCE(SUM(ri.quantity),0)::numeric                     AS qty,
             COALESCE(SUM(ri.quantity * ri.price_per_unit),0)::numeric AS amt
      FROM fb_stock_receipt_items ri
      JOIN fb_stock_receipts sr ON sr.id = ri.receipt_id
      WHERE sr.organization_id=$1 AND sr.status='confirmed'
        AND sr.receipt_date BETWEEN $2 AND $3
        AND ri.ingredient_id IS NOT NULL
      GROUP BY ri.ingredient_id
    `, [orgId, from, to]);

    const writeoffs = await db_.query(`
      SELECT wi.ingredient_id,
             COALESCE(SUM(wi.quantity),0)::numeric  AS qty,
             COALESCE(SUM(wi.total_cost),0)::numeric AS amt
      FROM fb_stock_writeoff_items wi
      JOIN fb_stock_writeoffs sw ON sw.id = wi.writeoff_id
      WHERE sw.organization_id=$1 AND sw.status='confirmed'
        AND sw.writeoff_date BETWEEN $2 AND $3
        AND wi.ingredient_id IS NOT NULL
      GROUP BY wi.ingredient_id
    `, [orgId, from, to]);

    const ingredients = await db_.query(`
      SELECT id, name, unit, category,
             current_stock::numeric AS closing_qty,
             cost_per_unit::numeric AS cost
      FROM fb_ingredients
      WHERE organization_id=$1 AND is_active=TRUE
      ORDER BY category NULLS LAST, name
    `, [orgId]);

    const recMap: Record<number, any> = {};
    for (const r of receipts.rows) recMap[r.ingredient_id] = r;
    const wofMap: Record<number, any> = {};
    for (const w of writeoffs.rows) wofMap[w.ingredient_id] = w;

    const rows = ingredients.rows
      .map((i: any) => {
        const rec = recMap[i.id] || { qty: 0, amt: 0 };
        const wof = wofMap[i.id] || { qty: 0, amt: 0 };
        const recQty = parseFloat(rec.qty) || 0;
        const wofQty = parseFloat(wof.qty) || 0;
        const closingQty = parseFloat(i.closing_qty) || 0;
        const cost = parseFloat(i.cost) || 0;
        const openingQty = Math.round((closingQty - recQty + wofQty) * 1000) / 1000;
        return {
          id: i.id,
          name: i.name,
          unit: i.unit,
          category: i.category || "—",
          opening_qty: openingQty,
          opening_amt: Math.round(openingQty * cost * 100) / 100,
          received_qty: recQty,
          received_amt: parseFloat(rec.amt) || 0,
          writeoff_qty: wofQty,
          writeoff_amt: parseFloat(wof.amt) || 0,
          closing_qty: closingQty,
          closing_amt: Math.round(closingQty * cost * 100) / 100,
          cost,
        };
      })
      .filter((r: any) => r.received_qty > 0 || r.writeoff_qty > 0 || r.closing_qty !== 0);

    res.json({ rows, from, to, total: rows.length });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// COST ACCOUNTING SUMMARY — Дашборд собівартості (Phase 2)
// Рах. 281 «Товари», 902 «СВОТ», 947 «Нестача», 631 «Постачальники», 719 «Доходи»
// ═══════════════════════════════════════════════════════════════════════════

router.get("/cost-accounting", async (req, res) => {
  try {
    const orgId = org(req);
    const db_ = (db as any).$client;
    const days = Math.min(365, Math.max(1, parseInt(String(req.query.days || "30"))));
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    // 1. Поточна вартість запасів (рах. 281) — з fb_ingredients
    const stockVal = await db_.query(`
      SELECT
        COUNT(*)::int                                              AS item_count,
        ROUND(SUM(current_stock * cost_per_unit)::numeric, 2)    AS total_value,
        COUNT(*) FILTER (WHERE current_stock = 0)::int           AS zero_stock,
        COUNT(*) FILTER (WHERE current_stock > 0
          AND current_stock <= min_stock)::int                   AS low_stock
      FROM fb_ingredients
      WHERE organization_id=$1 AND is_active=true
    `, [orgId]);

    // 2. Вартість по категоріях
    const byCategory = await db_.query(`
      SELECT
        COALESCE(category, 'Без категорії')                          AS category,
        COUNT(*)::int                                                 AS item_count,
        ROUND(SUM(current_stock * cost_per_unit)::numeric, 2)        AS value,
        ROUND(AVG(cost_per_unit)::numeric, 4)                        AS avg_cost
      FROM fb_ingredients
      WHERE organization_id=$1 AND is_active=true
      GROUP BY category
      ORDER BY value DESC NULLS LAST
    `, [orgId]);

    // 3. Автоматичні проводки з журналу (за останні N днів)
    const accMovements = await db_.query(`
      SELECT
        e.id, e.entry_date, e.amount, e.description,
        da.code AS debit_code, da.name AS debit_name,
        ca.code AS credit_code, ca.name AS credit_name
      FROM acc_entries e
      JOIN acc_accounts da ON da.id = e.debit_account_id
      JOIN acc_accounts ca ON ca.id = e.credit_account_id
      WHERE e.organization_id=$1
        AND e.is_manual = false
        AND e.entry_date >= $2::date
        AND (da.code IN ('281','902','947') OR ca.code IN ('281','631','719'))
      ORDER BY e.entry_date DESC, e.id DESC
      LIMIT 50
    `, [orgId, cutoffStr]);

    // 4. Підсумки по типах проводок
    const accSummary = await db_.query(`
      SELECT
        da.code AS debit_code, ca.code AS credit_code,
        COUNT(*)::int                                AS count,
        ROUND(SUM(e.amount)::numeric, 2)             AS total_amount
      FROM acc_entries e
      JOIN acc_accounts da ON da.id = e.debit_account_id
      JOIN acc_accounts ca ON ca.id = e.credit_account_id
      WHERE e.organization_id=$1
        AND e.is_manual = false
        AND e.entry_date >= $2::date
        AND (da.code IN ('281','902','947') OR ca.code IN ('281','631','719'))
      GROUP BY da.code, ca.code
      ORDER BY total_amount DESC
    `, [orgId, cutoffStr]);

    // 5. Food cost (теоретичний) з продажів
    const foodCost = await db_.query(`
      SELECT
        COALESCE(SUM(oi.total_price), 0)::numeric              AS revenue,
        COALESCE(SUM(oi.quantity * fi.cost_price), 0)::numeric AS theoretical_cost,
        CASE WHEN COALESCE(SUM(oi.total_price),0) > 0
             THEN ROUND(
               SUM(oi.quantity * COALESCE(fi.cost_price,0))
               / SUM(oi.total_price) * 100, 1)
             ELSE NULL END                                      AS food_cost_pct
      FROM fb_order_items oi
      JOIN fb_items fi ON fi.id = oi.item_id AND fi.organization_id=$1
      WHERE oi.organization_id=$1 AND oi.created_at >= $2::date
    `, [orgId, cutoffStr]);

    // 6. Нещодавні прихід/списання
    const recentReceipts = await db_.query(`
      SELECT id, receipt_date AS date, notes, total_amount, status
      FROM fb_stock_receipts
      WHERE organization_id=$1 AND status='confirmed' AND receipt_date >= $2::date
      ORDER BY receipt_date DESC LIMIT 10
    `, [orgId, cutoffStr]);

    const recentWriteoffs = await db_.query(`
      SELECT id, writeoff_date AS date, reason, notes, total_amount, status
      FROM fb_stock_writeoffs
      WHERE organization_id=$1 AND status='confirmed' AND writeoff_date >= $2::date
      ORDER BY writeoff_date DESC LIMIT 10
    `, [orgId, cutoffStr]);

    res.json({
      period: { days, from: cutoffStr },
      stock: {
        ...stockVal.rows[0],
        by_category: byCategory.rows,
      },
      food_cost: foodCost.rows[0] ?? { revenue: 0, theoretical_cost: 0, food_cost_pct: null },
      acc: {
        movements: accMovements.rows,
        summary: accSummary.rows,
      },
      recent_receipts: recentReceipts.rows,
      recent_writeoffs: recentWriteoffs.rows,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// COSTING SETTINGS — платник ПДВ (з дати), автоматичний стоп-лист
// ═══════════════════════════════════════════════════════════════════════════

router.get("/costing-settings", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const s = await getCostingSettings(db_, org(req));
    res.json({ settings: s, vat_payer_today: isVatPayerOn(s, new Date()) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.put("/costing-settings", async (req, res) => {
  try {
    const db_ = (db as any).$client;
    const cur = await getCostingSettings(db_, org(req));
    const b = req.body || {};
    const next = { ...cur };
    if (b.vat_payer !== undefined) next.vat_payer = b.vat_payer === true;
    if (b.vat_payer_from !== undefined) {
      if (b.vat_payer_from && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.vat_payer_from))) return res.status(400).json({ error: "Дата у форматі РРРР-ММ-ДД" });
      next.vat_payer_from = b.vat_payer_from || null;
    }
    if (b.auto_stop_list !== undefined) next.auto_stop_list = b.auto_stop_list === true;
    await saveConfigSection(db_, org(req), "costing", next as any);
    const stop = next.auto_stop_list ? await refreshAutoStopList(db_, org(req)) : null;
    res.json({ settings: next, vat_payer_today: isVatPayerOn(next, new Date()), stop_list: stop });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// BATCHES — партії й терміни придатності (FIFO)
// ═══════════════════════════════════════════════════════════════════════════

router.get("/batches", async (req, res) => {
  try {
    const days = Math.min(365, Math.max(0, parseInt(String(req.query.expiring_days ?? "")) || 0));
    const ingredientId = req.query.ingredient_id ? parseInt(String(req.query.ingredient_id)) : null;
    const { rows } = await (db as any).$client.query(
      `SELECT b.*, i.name AS ingredient_name, i.unit, s.name AS supplier_name, r.receipt_no, r.receipt_date
         FROM fb_stock_batches b
         JOIN fb_ingredients i ON i.id = b.ingredient_id
         LEFT JOIN fb_stock_receipts r ON r.id = b.receipt_id
         LEFT JOIN fb_suppliers s ON s.id = r.supplier_id
        WHERE b.organization_id = $1 AND b.status = 'active' AND b.quantity_left > 0
          AND ($2::int IS NULL OR b.ingredient_id = $2)
          AND ($3::int = 0 OR b.expiry_date <= (NOW() AT TIME ZONE 'Europe/Kyiv')::date + $3::int)
        ORDER BY b.expiry_date NULLS LAST, b.created_at
        LIMIT 500`, [org(req), ingredientId, days]);
    res.json({ batches: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Draft write-off (reason «expired») for every expired batch still in stock. The user reviews and confirms it. */
router.post("/batches/writeoff-expired", async (req, res) => {
  const db_ = (db as any).$client;
  const orgId = org(req);
  const client = await db_.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT b.ingredient_id, SUM(b.quantity_left) AS qty, i.unit, i.cost_per_unit, string_agg(COALESCE(b.batch_no, '#' || b.id), ', ') AS batches
         FROM fb_stock_batches b JOIN fb_ingredients i ON i.id = b.ingredient_id
        WHERE b.organization_id = $1 AND b.status = 'active' AND b.quantity_left > 0
          AND b.expiry_date < (NOW() AT TIME ZONE 'Europe/Kyiv')::date
        GROUP BY b.ingredient_id, i.unit, i.cost_per_unit`, [orgId]);
    if (!rows.length) { await client.query("ROLLBACK"); return res.json({ writeoff: null, items: 0 }); }
    const { rows: [wo] } = await client.query(
      `INSERT INTO fb_stock_writeoffs (organization_id, writeoff_date, reason, notes, created_by)
       VALUES ($1, (NOW() AT TIME ZONE 'Europe/Kyiv')::date, 'expired', 'Прострочені партії (сформовано автоматично)', $2) RETURNING *`, [orgId, uid(req)]);
    let total = 0;
    for (const r of rows) {
      const qty = Number(r.qty), cpu = Number(r.cost_per_unit) || 0;
      total += qty * cpu;
      await client.query(
        `INSERT INTO fb_stock_writeoff_items (writeoff_id, ingredient_id, quantity, unit, cost_per_unit, total_cost, notes, input_quantity, input_unit)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$3,$4)`, [wo.id, r.ingredient_id, qty, r.unit, cpu, Math.round(qty * cpu * 100) / 100, `Партії: ${r.batches}`.slice(0, 500)]);
    }
    await client.query(`UPDATE fb_stock_writeoffs SET total_amount = $1 WHERE id = $2`, [Math.round(total * 100) / 100, wo.id]);
    await client.query("COMMIT");
    res.json({ writeoff: wo, items: rows.length, total: Math.round(total * 100) / 100 });
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

export default router;
