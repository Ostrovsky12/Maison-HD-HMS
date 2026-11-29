/**
 * Kitchen costing and stock: one place for units, tech-card costing (brutto →
 * netto → output), semi-finished goods, the VAT costing mode, stock batches
 * (FIFO, expiry) and the automatic stop list.
 *
 * Rules (НП(С)БО 9 «Запаси», Збірник рецептур):
 *  - cost and stock use BRUTTO (what was bought and taken from the shelf);
 *    netto = brutto after cold processing, output = netto after heat;
 *  - a tech card describes `yield_quantity` portions (or kg/l of a
 *    semi-finished product), so per-portion values are divided by it;
 *  - a VAT payer keeps the input VAT out of the cost (it is a tax credit).
 */

export type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

// ─── Units ──────────────────────────────────────────────────────────────────

const UNIT_ALIASES: Record<string, string> = {
  "г": "г", "гр": "г", "g": "г", "gr": "г", "грам": "г",
  "кг": "кг", "kg": "кг",
  "мл": "мл", "ml": "мл",
  "л": "л", "l": "л", "літр": "л",
  "шт": "шт", "pcs": "шт", "pc": "шт",
  "пляш": "пляш", "пл": "пляш", "btl": "пляш",
  "пач": "пач", "упак": "упак", "пор": "пор",
};

export function normUnit(unit: unknown): string {
  const u = String(unit ?? "").trim().toLowerCase().replace(/\.$/, "");
  return UNIT_ALIASES[u] ?? u;
}

const TO_BASE: Record<string, { dim: "mass" | "volume"; f: number }> = {
  "г": { dim: "mass", f: 0.001 }, "кг": { dim: "mass", f: 1 },
  "мл": { dim: "volume", f: 0.001 }, "л": { dim: "volume", f: 1 },
};

/** Factor to turn `from` into `to`; null when the units are not convertible (кг → шт). */
export function unitFactor(from: unknown, to: unknown): number | null {
  const a = normUnit(from), b = normUnit(to);
  if (!a || !b || a === b) return 1;
  const fa = TO_BASE[a], fb = TO_BASE[b];
  if (fa && fb && fa.dim === fb.dim) return fa.f / fb.f;
  // Mass ↔ volume: kitchen convention 1 л ≈ 1 кг (water, milk, oil within a few %).
  if (fa && fb) return fa.f / fb.f;
  return null;
}

/** Converts a quantity; incompatible units keep the number and set `ok: false`. */
export function convertQty(qty: number, from: unknown, to: unknown): { qty: number; ok: boolean } {
  const f = unitFactor(from, to);
  return f === null ? { qty, ok: false } : { qty: qty * f, ok: true };
}

const num = (v: unknown, d = 0): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : d;
};
const round = (v: number, p = 4) => Math.round(v * 10 ** p) / 10 ** p;

// ─── Processing losses ──────────────────────────────────────────────────────

/** Netto after cold processing and output after heat processing, from brutto. */
export function processLine(gross: number, coldLossPct: number, hotLossPct: number) {
  const cold = Math.min(Math.max(coldLossPct, 0), 100), hot = Math.min(Math.max(hotLossPct, 0), 100);
  const net = gross * (1 - cold / 100);
  const output = net * (1 - hot / 100);
  return { net: round(net), output: round(output) };
}

/**
 * Seasonal cold-processing loss of an ingredient for a date. `seasonal` is a
 * list like [{ from: "09-01", to: "10-31", pct: 25 }, { from: "01-01", to: "02-28", pct: 35 }]
 * (Збірник рецептур: картопля, морква, буряк, капуста).
 */
export function seasonalLoss(seasonal: unknown, fallback: number, date = new Date()): number {
  if (!Array.isArray(seasonal)) return fallback;
  const md = `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  for (const s of seasonal) {
    const from = String(s?.from ?? ""), to = String(s?.to ?? ""), pct = num(s?.pct, NaN);
    if (!/^\d\d-\d\d$/.test(from) || !/^\d\d-\d\d$/.test(to) || !Number.isFinite(pct)) continue;
    const inside = from <= to ? md >= from && md <= to : md >= from || md <= to;
    if (inside) return pct;
  }
  return fallback;
}

// ─── Settings: VAT costing mode, stop list ──────────────────────────────────

export interface CostingSettings {
  /** The venue is (or will be) a VAT payer. */
  vat_payer: boolean;
  /** VAT payer from this date (YYYY-MM-DD); empty = always. */
  vat_payer_from: string | null;
  /** Put dishes on the stop list automatically when an ingredient runs out. */
  auto_stop_list: boolean;
}

export const DEFAULT_COSTING: CostingSettings = { vat_payer: false, vat_payer_from: null, auto_stop_list: false };

export async function getCostingSettings(db: Db, orgId: number): Promise<CostingSettings> {
  try {
    const { rows } = await db.query(
      `SELECT data FROM fb_config_settings WHERE organization_id = $1 AND section = 'costing' LIMIT 1`, [orgId]);
    const d = rows[0]?.data || {};
    const from = typeof d.vat_payer_from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.vat_payer_from) ? d.vat_payer_from : null;
    return { vat_payer: d.vat_payer === true, vat_payer_from: from, auto_stop_list: d.auto_stop_list === true };
  } catch {
    return { ...DEFAULT_COSTING };
  }
}

/**
 * Merges `data` into one fb_config_settings section. Works with or without the (organization_id, section)
 * unique constraint, which older databases only get once the F&B config page has been opened.
 */
export async function saveConfigSection(db: Db, orgId: number, section: string, data: Record<string, unknown>) {
  const json = JSON.stringify(data);
  const { rowCount } = await db.query(
    `UPDATE fb_config_settings SET data = data || $3::jsonb, updated_at = NOW() WHERE organization_id = $1 AND section = $2::text`,
    [orgId, section, json]);
  if (!rowCount) {
    await db.query(
      `INSERT INTO fb_config_settings (organization_id, section, data, updated_at)
       SELECT $1::int, $2::text, $3::jsonb, NOW()
        WHERE NOT EXISTS (SELECT 1 FROM fb_config_settings WHERE organization_id = $1::int AND section = $2::text)`,
      [orgId, section, json]);
  }
}

/** Whether input VAT is excluded from the cost of goods received on `date`. */
export function isVatPayerOn(s: CostingSettings, date: string | Date): boolean {
  if (!s.vat_payer) return false;
  if (!s.vat_payer_from) return true;
  const d = typeof date === "string" ? date.slice(0, 10) : date.toISOString().slice(0, 10);
  return d >= s.vat_payer_from;
}

/**
 * Cost of one base unit of a receipt line. Prices on Ukrainian invoices are
 * taken with VAT; a VAT payer removes the VAT (tax credit, Дт 644).
 */
export function receiptUnitCost(pricePerReceiptUnit: number, conversion: number, vatRate: number, vatPayer: boolean) {
  const conv = conversion > 0 ? conversion : 1;
  const gross = pricePerReceiptUnit / conv;
  const net = vatPayer && vatRate > 0 ? gross / (1 + vatRate / 100) : gross;
  return round(net, 6);
}

// ─── Schema ─────────────────────────────────────────────────────────────────

let schemaReady: Promise<void> | null = null;

/**
 * Idempotent DDL for the warehouse (the tables were created outside the repo
 * before, so a fresh database could not start the warehouse). Follows the
 * project's CREATE/ADD COLUMN IF NOT EXISTS convention.
 */
export function ensureKitchenSchema(db: Db): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS fb_suppliers (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, name VARCHAR(255) NOT NULL,
          contact_name TEXT, phone TEXT, email TEXT, address TEXT, edrpou VARCHAR(20), ipn VARCHAR(20),
          is_vat_payer BOOLEAN NOT NULL DEFAULT false, payment_terms TEXT, delivery_days INT DEFAULT 1, notes TEXT,
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS fb_ingredients (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, name VARCHAR(255) NOT NULL,
          unit VARCHAR(20) NOT NULL DEFAULT 'кг', category VARCHAR(100),
          current_stock NUMERIC(12,3) DEFAULT 0, min_stock NUMERIC(12,3) DEFAULT 0, cost_per_unit NUMERIC(10,4) DEFAULT 0,
          supplier_id INT, barcode VARCHAR(100), is_active BOOLEAN NOT NULL DEFAULT true, warehouse_id INT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(), updated_at TIMESTAMP NOT NULL DEFAULT NOW());
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS cold_loss_pct NUMERIC(5,2);
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS hot_loss_pct NUMERIC(5,2);
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS seasonal_losses JSONB;
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS storage_temp_min NUMERIC(5,1);
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS storage_temp_max NUMERIC(5,1);
        ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS shelf_life_days INT;

        CREATE TABLE IF NOT EXISTS fb_recipe_cards (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, menu_item_id INT, name VARCHAR(255) NOT NULL,
          card_number VARCHAR(50), yield_quantity NUMERIC(12,3) NOT NULL DEFAULT 1, yield_unit VARCHAR(20) NOT NULL DEFAULT 'пор',
          prep_time_min INT, cook_time_min INT, technology TEXT, notes TEXT,
          nutrition_proteins NUMERIC(8,2), nutrition_fats NUMERIC(8,2), nutrition_carbs NUMERIC(8,2), nutrition_calories NUMERIC(8,2),
          markup_pct NUMERIC(8,2) DEFAULT 200, storage_temp TEXT, storage_days NUMERIC(8,2), allergens TEXT,
          cost_per_portion NUMERIC(12,4) DEFAULT 0, is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS is_semi_finished BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS output_weight NUMERIC(12,3);
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS cost_warnings JSONB;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS cost_updated_at TIMESTAMPTZ;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS haccp_core_temp_c NUMERIC(5,1);
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS haccp_hold_minutes INT;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS haccp_cool_to_c NUMERIC(5,1);
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS haccp_cool_minutes INT;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS haccp_hazards TEXT;
        ALTER TABLE fb_recipe_cards ADD COLUMN IF NOT EXISTS shelf_life_hours INT;
        CREATE INDEX IF NOT EXISTS idx_fb_recipe_cards_item ON fb_recipe_cards (organization_id, menu_item_id) WHERE is_active;

        CREATE TABLE IF NOT EXISTS fb_recipe_card_items (
          id SERIAL PRIMARY KEY, recipe_id INT NOT NULL, ingredient_id INT,
          gross_quantity NUMERIC(12,4) NOT NULL DEFAULT 0, net_quantity NUMERIC(12,4) NOT NULL DEFAULT 0,
          unit VARCHAR(20) NOT NULL DEFAULT 'г', loss_pct NUMERIC(5,2) DEFAULT 0, notes TEXT);
        ALTER TABLE fb_recipe_card_items ALTER COLUMN ingredient_id DROP NOT NULL;
        ALTER TABLE fb_recipe_card_items ADD COLUMN IF NOT EXISTS semi_recipe_id INT;
        ALTER TABLE fb_recipe_card_items ADD COLUMN IF NOT EXISTS cold_loss_pct NUMERIC(5,2);
        ALTER TABLE fb_recipe_card_items ADD COLUMN IF NOT EXISTS hot_loss_pct NUMERIC(5,2) NOT NULL DEFAULT 0;
        ALTER TABLE fb_recipe_card_items ADD COLUMN IF NOT EXISTS output_quantity NUMERIC(12,4);
        CREATE INDEX IF NOT EXISTS idx_fb_recipe_card_items_recipe ON fb_recipe_card_items (recipe_id);

        CREATE TABLE IF NOT EXISTS fb_costing_cards (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, recipe_id INT NOT NULL, card_number VARCHAR(50) NOT NULL,
          valid_from DATE NOT NULL DEFAULT CURRENT_DATE, vat_payer BOOLEAN NOT NULL DEFAULT false,
          yield_quantity NUMERIC(12,3) NOT NULL, yield_unit VARCHAR(20) NOT NULL,
          cost_per_portion NUMERIC(12,4) NOT NULL, markup_pct NUMERIC(8,2), selling_price NUMERIC(12,2),
          lines JSONB NOT NULL, created_by INT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS idx_fb_costing_cards_recipe ON fb_costing_cards (organization_id, recipe_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS fb_stock_receipts (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, supplier_id INT, receipt_no VARCHAR(100),
          receipt_date DATE NOT NULL DEFAULT CURRENT_DATE, notes TEXT, invoice_image TEXT,
          status VARCHAR(20) NOT NULL DEFAULT 'draft', total_amount NUMERIC(14,2) NOT NULL DEFAULT 0, vat_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
          payment_type VARCHAR(20) NOT NULL DEFAULT 'unpaid', created_by INT, confirmed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        ALTER TABLE fb_stock_receipts ADD COLUMN IF NOT EXISTS vat_payer BOOLEAN;
        CREATE TABLE IF NOT EXISTS fb_stock_receipt_items (
          id SERIAL PRIMARY KEY, receipt_id INT NOT NULL, ingredient_id INT, name TEXT NOT NULL DEFAULT '',
          quantity NUMERIC(14,4) NOT NULL DEFAULT 0, unit VARCHAR(20), receipt_unit VARCHAR(20), conversion_factor NUMERIC(14,6) DEFAULT 1,
          price_per_unit NUMERIC(14,4) NOT NULL DEFAULT 0, total_price NUMERIC(14,2) NOT NULL DEFAULT 0,
          vat_rate NUMERIC(5,2) DEFAULT 20, vat_amount NUMERIC(14,2) DEFAULT 0,
          is_new_ingredient BOOLEAN DEFAULT false, match_confidence INT, item_type VARCHAR(20) DEFAULT 'ingredient');
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS batch_no VARCHAR(100);
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS production_date DATE;
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS expiry_date DATE;
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS received_temp_c NUMERIC(5,1);
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS quality_ok BOOLEAN;
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS quality_notes TEXT;
        ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(14,6);
        CREATE INDEX IF NOT EXISTS idx_fb_stock_receipt_items_receipt ON fb_stock_receipt_items (receipt_id);

        CREATE TABLE IF NOT EXISTS fb_stock_writeoffs (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, writeoff_date DATE NOT NULL DEFAULT CURRENT_DATE,
          reason VARCHAR(50), writeoff_type VARCHAR(50), notes TEXT, notes_detail TEXT,
          status VARCHAR(20) NOT NULL DEFAULT 'draft', total_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
          created_by INT, confirmed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        ALTER TABLE fb_stock_writeoffs ADD COLUMN IF NOT EXISTS order_id INT;
        ALTER TABLE fb_stock_writeoffs ADD COLUMN IF NOT EXISTS responsible_name TEXT;
        ALTER TABLE fb_stock_writeoffs ADD COLUMN IF NOT EXISTS commission TEXT;
        ALTER TABLE fb_stock_writeoffs ADD COLUMN IF NOT EXISTS photo TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS uq_fb_stock_writeoffs_auto_sale
          ON fb_stock_writeoffs (organization_id, order_id) WHERE reason = 'auto_sale' AND order_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS fb_stock_writeoff_items (
          id SERIAL PRIMARY KEY, writeoff_id INT NOT NULL, ingredient_id INT NOT NULL,
          quantity NUMERIC(14,4) NOT NULL DEFAULT 0, unit VARCHAR(20), cost_per_unit NUMERIC(14,6) DEFAULT 0,
          total_cost NUMERIC(14,2) DEFAULT 0, notes TEXT);
        ALTER TABLE fb_stock_writeoff_items ADD COLUMN IF NOT EXISTS input_quantity NUMERIC(14,4);
        ALTER TABLE fb_stock_writeoff_items ADD COLUMN IF NOT EXISTS input_unit VARCHAR(20);
        CREATE INDEX IF NOT EXISTS idx_fb_stock_writeoff_items_wo ON fb_stock_writeoff_items (writeoff_id);

        CREATE TABLE IF NOT EXISTS fb_stock_batches (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, ingredient_id INT NOT NULL,
          receipt_id INT, receipt_item_id INT, batch_no VARCHAR(100), production_date DATE, expiry_date DATE,
          quantity_received NUMERIC(14,4) NOT NULL, quantity_left NUMERIC(14,4) NOT NULL,
          unit_cost NUMERIC(14,6), received_temp_c NUMERIC(5,1), status VARCHAR(16) NOT NULL DEFAULT 'active',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS idx_fb_stock_batches_fifo ON fb_stock_batches (organization_id, ingredient_id, status, expiry_date);

        CREATE TABLE IF NOT EXISTS fb_workshops (
          id SERIAL PRIMARY KEY, organization_id INT NOT NULL, name VARCHAR(200) NOT NULL, poster_id VARCHAR(50),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      `);
      // Columns read by costing reports, print cards and the stop list.
      await db.query(`
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS cost_price NUMERIC(12,4);
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS cost_updated_at TIMESTAMPTZ;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS weight_g NUMERIC(10,2);
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS workshop_id INT;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS barcode VARCHAR(100);
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS is_stop_list BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS stop_reason TEXT;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS stop_source VARCHAR(10);
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS stopped_by INT;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS stop_until TIMESTAMPTZ;
        ALTER TABLE fb_items ADD COLUMN IF NOT EXISTS portions_left INT;
      `);
      // Legacy single loss % becomes the cold-processing loss.
      await db.query(`UPDATE fb_recipe_card_items SET cold_loss_pct = COALESCE(loss_pct, 0) WHERE cold_loss_pct IS NULL`);
    })().catch(error => { schemaReady = null; throw error; });
  }
  return schemaReady;
}

/** For tests: forget that the schema was prepared (a new DB/schema). */
export function resetKitchenSchemaCache() { schemaReady = null; }

// ─── Tech cards: expansion and cost ─────────────────────────────────────────

export interface Need { ingredientId: number; name: string; unit: string; quantity: number; costPerUnit: number }
export interface CostLine {
  kind: "ingredient" | "semi";
  ingredient_id: number | null; semi_recipe_id: number | null; name: string;
  unit: string; gross: number; net: number; output: number;
  /** Brutto in the ingredient's stock unit (per tech-card batch). */
  stock_qty: number; stock_unit: string; cost_per_unit: number; amount: number;
}

const MAX_DEPTH = 5;

async function loadCard(db: Db, orgId: number, recipeId: number) {
  const { rows } = await db.query(
    `SELECT id, name, yield_quantity, yield_unit, output_weight, is_semi_finished, menu_item_id
       FROM fb_recipe_cards WHERE id = $1 AND organization_id = $2`, [recipeId, orgId]);
  return rows[0] ?? null;
}

async function loadCardLines(db: Db, orgId: number, recipeId: number) {
  const { rows } = await db.query(
    `SELECT rci.id, rci.ingredient_id, rci.semi_recipe_id, rci.gross_quantity, rci.net_quantity, rci.output_quantity,
            rci.unit, COALESCE(rci.cold_loss_pct, rci.loss_pct, 0) AS cold_loss_pct, COALESCE(rci.hot_loss_pct, 0) AS hot_loss_pct,
            i.name AS ingredient_name, i.unit AS ingredient_unit, i.cost_per_unit,
            s.name AS semi_name
       FROM fb_recipe_card_items rci
       LEFT JOIN fb_ingredients i ON i.id = rci.ingredient_id AND i.organization_id = $2
       LEFT JOIN fb_recipe_cards s ON s.id = rci.semi_recipe_id AND s.organization_id = $2
      WHERE rci.recipe_id = $1
      ORDER BY rci.id`, [recipeId, orgId]);
  return rows;
}

/** Portions of a semi-finished card represented by `qty unit` of it. */
function semiPortions(qty: number, unit: string, card: any): { portions: number; ok: boolean } {
  const yieldQty = num(card.yield_quantity, 1) || 1;
  const yieldUnit = normUnit(card.yield_unit || "пор");
  const u = normUnit(unit);
  if (u === yieldUnit || ((u === "пор" || u === "шт") && (yieldUnit === "пор" || yieldUnit === "шт"))) {
    return { portions: qty / yieldQty, ok: true };
  }
  const f = unitFactor(u, yieldUnit);
  if (f !== null && TO_BASE[u] && TO_BASE[yieldUnit]) return { portions: (qty * f) / yieldQty, ok: true };
  // Semi-finished measured in portions but used by weight: use its output weight per portion.
  const outW = num(card.output_weight);
  if ((yieldUnit === "пор" || yieldUnit === "шт") && outW > 0 && TO_BASE[u]) {
    const grams = qty * (unitFactor(u, "г") ?? 1);
    return { portions: grams / outW, ok: true };
  }
  return { portions: qty / yieldQty, ok: false };
}

/**
 * Ingredients (in stock units, brutto) needed for `portions` portions of a
 * tech card, semi-finished cards expanded recursively.
 */
export async function expandRecipe(db: Db, orgId: number, recipeId: number, portions: number,
  warnings: string[] = [], depth = 0, path: number[] = []): Promise<Map<number, Need>> {
  const out = new Map<number, Need>();
  if (depth > MAX_DEPTH || path.includes(recipeId)) {
    warnings.push("Напівфабрикат посилається сам на себе або вкладеність понад 5 рівнів");
    return out;
  }
  const card = await loadCard(db, orgId, recipeId);
  if (!card) return out;
  const yieldQty = num(card.yield_quantity, 1) || 1;
  for (const line of await loadCardLines(db, orgId, recipeId)) {
    const gross = num(line.gross_quantity) || num(line.net_quantity);
    if (gross <= 0) continue;
    if (line.semi_recipe_id) {
      const semi = await loadCard(db, orgId, Number(line.semi_recipe_id));
      if (!semi) { warnings.push(`Напівфабрикат #${line.semi_recipe_id} не знайдено`); continue; }
      const sp = semiPortions(gross, line.unit, semi);
      if (!sp.ok) warnings.push(`«${semi.name}»: одиниця ${line.unit} не узгоджується з виходом ${semi.yield_unit}`);
      const sub = await expandRecipe(db, orgId, Number(semi.id), (sp.portions * portions) / yieldQty, warnings, depth + 1, [...path, recipeId]);
      for (const [id, n] of sub) addNeed(out, n, id);
      continue;
    }
    if (!line.ingredient_id || !line.ingredient_name) continue;
    const conv = convertQty(gross, line.unit, line.ingredient_unit);
    if (!conv.ok) warnings.push(`«${line.ingredient_name}»: ${line.unit} не переводиться в ${line.ingredient_unit}`);
    addNeed(out, {
      ingredientId: Number(line.ingredient_id), name: line.ingredient_name, unit: line.ingredient_unit,
      quantity: (conv.qty * portions) / yieldQty, costPerUnit: num(line.cost_per_unit),
    }, Number(line.ingredient_id));
  }
  return out;
}

function addNeed(map: Map<number, Need>, n: Need, id: number) {
  const prev = map.get(id);
  if (prev) prev.quantity += n.quantity; else map.set(id, { ...n });
}

/** Cost of one yield unit (portion) of a tech card and the calculation lines (per whole card batch). */
export async function computeRecipeCost(db: Db, orgId: number, recipeId: number, depth = 0, path: number[] = []) {
  const warnings: string[] = [];
  const card = await loadCard(db, orgId, recipeId);
  if (!card) return null;
  const yieldQty = num(card.yield_quantity, 1) || 1;
  const lines: CostLine[] = [];
  let batchCost = 0, outputSum = 0, outputComparable = true;
  for (const line of await loadCardLines(db, orgId, recipeId)) {
    const gross = num(line.gross_quantity) || num(line.net_quantity);
    const { net, output } = processLine(gross, num(line.cold_loss_pct), num(line.hot_loss_pct));
    const toG = unitFactor(line.unit, "г");
    if (toG !== null && TO_BASE[normUnit(line.unit)]) outputSum += output * toG; else outputComparable = false;
    if (line.semi_recipe_id) {
      const semi = await loadCard(db, orgId, Number(line.semi_recipe_id));
      if (!semi || depth >= MAX_DEPTH || path.includes(Number(line.semi_recipe_id))) {
        warnings.push(`Напівфабрикат «${line.semi_name || line.semi_recipe_id}» не врахований`);
        continue;
      }
      const sub = await computeRecipeCost(db, orgId, Number(semi.id), depth + 1, [...path, recipeId]);
      const sp = semiPortions(gross, line.unit, semi);
      if (!sp.ok) warnings.push(`«${semi.name}»: одиниця ${line.unit} не узгоджується з виходом ${semi.yield_unit}`);
      warnings.push(...(sub?.warnings ?? []).map(w => `${semi.name}: ${w}`));
      const amount = sp.portions * (sub?.cost_per_portion ?? 0);
      batchCost += amount;
      lines.push({ kind: "semi", ingredient_id: null, semi_recipe_id: Number(semi.id), name: `${semi.name} (н/ф)`, unit: line.unit,
        gross, net, output, stock_qty: round(sp.portions), stock_unit: semi.yield_unit,
        cost_per_unit: round(sub?.cost_per_portion ?? 0), amount: round(amount, 2) });
      continue;
    }
    if (!line.ingredient_id || !line.ingredient_name) continue;
    const conv = convertQty(gross, line.unit, line.ingredient_unit);
    if (!conv.ok) warnings.push(`«${line.ingredient_name}»: ${line.unit} не переводиться в ${line.ingredient_unit}`);
    const cpu = num(line.cost_per_unit);
    if (cpu <= 0) warnings.push(`«${line.ingredient_name}»: немає ціни (зробіть прихід)`);
    const amount = conv.qty * cpu;
    batchCost += amount;
    lines.push({ kind: "ingredient", ingredient_id: Number(line.ingredient_id), semi_recipe_id: null, name: line.ingredient_name,
      unit: line.unit, gross, net, output, stock_qty: round(conv.qty), stock_unit: line.ingredient_unit,
      cost_per_unit: round(cpu), amount: round(amount, 2) });
  }
  // Output check: the sum of outputs should match the declared output (вихід).
  const declared = num(card.output_weight);
  if (declared > 0 && outputComparable && outputSum > 0) {
    const perPortion = (normUnit(card.yield_unit) === "пор" || normUnit(card.yield_unit) === "шт") ? outputSum / yieldQty : outputSum;
    const diff = Math.abs(perPortion - declared) / declared;
    if (diff > 0.05) warnings.push(`Вихід за інгредієнтами ${Math.round(perPortion)} г, а заявлено ${declared} г`);
  }
  return {
    recipe_id: recipeId, yield_quantity: yieldQty, yield_unit: card.yield_unit,
    batch_cost: round(batchCost, 2), cost_per_portion: round(batchCost / yieldQty),
    output_sum_g: outputComparable ? round(outputSum, 1) : null, lines, warnings: [...new Set(warnings)],
  };
}

/** Lines of the menu editor's tech card (fb_items.tech_card, brutto in grams by default). */
function jsonTechLines(techCard: unknown): Array<{ ingredient_id: number; brutto: number; unit: string; waste_pct: number }> {
  if (!Array.isArray(techCard)) return [];
  return techCard
    .map((l: any) => ({ ingredient_id: Number(l?.ingredient_id), brutto: num(l?.brutto ?? l?.quantity), unit: String(l?.unit || "г"), waste_pct: num(l?.waste_pct) }))
    .filter(l => Number.isSafeInteger(l.ingredient_id) && l.ingredient_id > 0 && l.brutto > 0);
}

/** Ingredient needs (stock units, brutto) for `qty` sales of a menu item, plus selected modifier options. */
export async function itemNeeds(db: Db, orgId: number, itemId: number, qty: number, modifierOptionIds: number[] = [], warnings: string[] = []) {
  const out = new Map<number, Need>();
  const { rows: [item] } = await db.query(
    `SELECT fi.id, fi.item_type, fi.tech_card, fi.ingredient_id, ing.name AS ing_name, ing.unit AS ing_unit, ing.cost_per_unit AS ing_cost
       FROM fb_items fi LEFT JOIN fb_ingredients ing ON ing.id = fi.ingredient_id AND ing.organization_id = fi.organization_id
      WHERE fi.id = $1 AND fi.organization_id = $2`, [itemId, orgId]);
  if (!item) return out;
  const { rows: [card] } = await db.query(
    `SELECT id FROM fb_recipe_cards WHERE menu_item_id = $1 AND organization_id = $2 AND is_active = true ORDER BY id DESC LIMIT 1`, [itemId, orgId]);
  if (card) {
    for (const [id, n] of await expandRecipe(db, orgId, Number(card.id), qty, warnings)) addNeed(out, n, id);
  } else if (item.item_type !== "goods" && jsonTechLines(item.tech_card).length) {
    await addJsonLines(db, orgId, jsonTechLines(item.tech_card), qty, out, warnings);
  } else if (item.ingredient_id && item.ing_unit) {
    addNeed(out, { ingredientId: Number(item.ingredient_id), name: item.ing_name, unit: item.ing_unit, quantity: qty, costPerUnit: num(item.ing_cost) }, Number(item.ingredient_id));
  }
  const optIds = modifierOptionIds.filter(id => Number.isSafeInteger(id) && id > 0);
  if (optIds.length) {
    const { rows } = await db.query(
      `SELECT id, tech_card FROM fb_modifier_options WHERE id = ANY($1::int[]) AND organization_id = $2 AND tech_card IS NOT NULL`, [optIds, orgId]);
    for (const opt of rows) await addJsonLines(db, orgId, jsonTechLines(opt.tech_card), qty, out, warnings);
  }
  return out;
}

async function addJsonLines(db: Db, orgId: number, lines: ReturnType<typeof jsonTechLines>, qty: number, out: Map<number, Need>, warnings: string[]) {
  if (!lines.length) return;
  const { rows } = await db.query(
    `SELECT id, name, unit, cost_per_unit FROM fb_ingredients WHERE organization_id = $1 AND id = ANY($2::int[])`,
    [orgId, [...new Set(lines.map(l => l.ingredient_id))]]);
  const byId = new Map(rows.map((r: any) => [Number(r.id), r]));
  for (const l of lines) {
    const ing: any = byId.get(l.ingredient_id);
    if (!ing) continue;
    const conv = convertQty(l.brutto, l.unit, ing.unit);
    if (!conv.ok) warnings.push(`«${ing.name}»: ${l.unit} не переводиться в ${ing.unit}`);
    addNeed(out, { ingredientId: Number(ing.id), name: ing.name, unit: ing.unit, quantity: conv.qty * qty, costPerUnit: num(ing.cost_per_unit) }, Number(ing.id));
  }
}

/** Cost price of a menu item from its tech card at current stock prices (brutto). */
export async function computeItemCost(db: Db, orgId: number, itemId: number) {
  const warnings: string[] = [];
  const { rows: [card] } = await db.query(
    `SELECT id FROM fb_recipe_cards WHERE menu_item_id = $1 AND organization_id = $2 AND is_active = true ORDER BY id DESC LIMIT 1`, [itemId, orgId]);
  if (card) {
    const c = await computeRecipeCost(db, orgId, Number(card.id));
    return c ? { cost: c.cost_per_portion, source: "recipe_card" as const, warnings: c.warnings } : null;
  }
  const needs = await itemNeeds(db, orgId, itemId, 1, [], warnings);
  if (!needs.size) return null;
  let cost = 0;
  for (const n of needs.values()) cost += n.quantity * n.costPerUnit;
  return { cost: round(cost), source: "tech_card" as const, warnings };
}

/** Recalculates and stores a tech card's cost, its menu item cost and every card that uses it as a semi-finished product. */
export async function recalcRecipe(db: Db, orgId: number, recipeId: number, seen = new Set<number>()) {
  if (seen.has(recipeId)) return;
  seen.add(recipeId);
  const c = await computeRecipeCost(db, orgId, recipeId);
  if (!c) return;
  const { rows: [card] } = await db.query(
    `UPDATE fb_recipe_cards SET cost_per_portion = $1, cost_warnings = $2::jsonb, cost_updated_at = NOW()
      WHERE id = $3 AND organization_id = $4 RETURNING menu_item_id`,
    [c.cost_per_portion, JSON.stringify(c.warnings), recipeId, orgId]);
  if (card?.menu_item_id) await recalcItemCost(db, orgId, Number(card.menu_item_id));
  const { rows: parents } = await db.query(
    `SELECT DISTINCT rc.id FROM fb_recipe_card_items rci JOIN fb_recipe_cards rc ON rc.id = rci.recipe_id
      WHERE rci.semi_recipe_id = $1 AND rc.organization_id = $2 AND rc.is_active`, [recipeId, orgId]);
  for (const p of parents) await recalcRecipe(db, orgId, Number(p.id), seen);
  return c;
}

export async function recalcItemCost(db: Db, orgId: number, itemId: number) {
  const c = await computeItemCost(db, orgId, itemId);
  if (!c) return null;
  await db.query(`UPDATE fb_items SET cost_price = $1, cost_updated_at = NOW() WHERE id = $2 AND organization_id = $3`, [c.cost, itemId, orgId]);
  return c;
}

/** After prices of ingredients changed (receipt, storno): refresh every card and item that uses them. */
export async function recalcForIngredients(db: Db, orgId: number, ingredientIds: number[]) {
  const ids = [...new Set(ingredientIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return;
  const { rows: cards } = await db.query(
    `SELECT DISTINCT rc.id FROM fb_recipe_card_items rci JOIN fb_recipe_cards rc ON rc.id = rci.recipe_id
      WHERE rci.ingredient_id = ANY($1::int[]) AND rc.organization_id = $2 AND rc.is_active`, [ids, orgId]);
  const seen = new Set<number>();
  for (const c of cards) await recalcRecipe(db, orgId, Number(c.id), seen);
  const { rows: items } = await db.query(
    `SELECT fi.id FROM fb_items fi
      WHERE fi.organization_id = $1
        AND NOT EXISTS (SELECT 1 FROM fb_recipe_cards rc WHERE rc.menu_item_id = fi.id AND rc.organization_id = $1 AND rc.is_active)
        AND (fi.ingredient_id = ANY($2::int[])
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(fi.tech_card) = 'array' THEN fi.tech_card ELSE '[]'::jsonb END) l
                         WHERE (l->>'ingredient_id') ~ '^[0-9]+$' AND (l->>'ingredient_id')::int = ANY($2::int[])))`,
    [orgId, ids]);
  for (const it of items) await recalcItemCost(db, orgId, Number(it.id));
}

// ─── Stock movements and batches (FIFO by expiry) ───────────────────────────

/** Takes `qty` from the oldest batches (earliest expiry first). Batches only track; the ingredient stock stays the total. */
export async function consumeBatches(db: Db, orgId: number, ingredientId: number, qty: number) {
  let left = qty;
  if (left <= 0) return;
  const { rows } = await db.query(
    `SELECT id, quantity_left FROM fb_stock_batches
      WHERE organization_id = $1 AND ingredient_id = $2 AND status = 'active' AND quantity_left > 0
      ORDER BY expiry_date NULLS LAST, created_at, id FOR UPDATE`, [orgId, ingredientId]);
  for (const b of rows) {
    if (left <= 0) break;
    const take = Math.min(left, num(b.quantity_left));
    await db.query(
      `UPDATE fb_stock_batches SET quantity_left = quantity_left - $1,
              status = CASE WHEN quantity_left - $1 <= 0.0001 THEN 'used' ELSE status END WHERE id = $2`, [take, b.id]);
    left -= take;
  }
}

/** Removes stock (sale, write-off). Negative stock is kept visible on purpose: it signals a shortage or a wrong tech card. */
export async function takeStock(db: Db, orgId: number, ingredientId: number, qty: number) {
  const { rows: [r] } = await db.query(
    `UPDATE fb_ingredients SET current_stock = COALESCE(current_stock, 0) - $1, updated_at = NOW()
      WHERE id = $2 AND organization_id = $3 RETURNING current_stock, name`, [qty, ingredientId, orgId]);
  await consumeBatches(db, orgId, ingredientId, qty);
  return r ? { stock: num(r.current_stock), name: r.name as string } : null;
}

// ─── Sale deduction ─────────────────────────────────────────────────────────

/**
 * Writes off ingredients for a paid order (brutto from tech cards, semi-finished
 * expanded, modifiers included, cancelled lines excluded). Idempotent per order.
 */
export async function deductOrderStock(pool: { connect: () => Promise<any> }, orgId: number, orderId: number, userId: number | null, label: string) {
  const client = await pool.connect();
  try {
    await ensureKitchenSchema(client);
    await client.query("BEGIN");
    const { rows: exists } = await client.query(
      `SELECT id FROM fb_stock_writeoffs WHERE organization_id = $1 AND order_id = $2 AND reason = 'auto_sale' LIMIT 1`, [orgId, orderId]);
    if (exists.length) { await client.query("ROLLBACK"); return { writeoffId: exists[0].id, lines: 0, totalCost: 0, duplicate: true }; }
    const { rows: orderItems } = await client.query(
      `SELECT item_id, quantity, name, modifiers FROM fb_order_items
        WHERE order_id = $1 AND organization_id = $2 AND COALESCE(status::text, '') <> 'cancelled' AND item_id IS NOT NULL`, [orderId, orgId]);
    const warnings: string[] = [];
    const merged = new Map<number, Need & { dishes: Set<string> }>();
    for (const oi of orderItems) {
      const mods = Array.isArray(oi.modifiers) ? oi.modifiers.map((m: any) => Number(m?.optionId ?? m?.option_id ?? m?.id)).filter(Boolean) : [];
      const needs = await itemNeeds(client, orgId, Number(oi.item_id), num(oi.quantity, 1), mods, warnings);
      for (const [id, n] of needs) {
        const prev = merged.get(id);
        if (prev) { prev.quantity += n.quantity; prev.dishes.add(oi.name); }
        else merged.set(id, { ...n, dishes: new Set([oi.name]) });
      }
    }
    if (!merged.size) { await client.query("ROLLBACK"); return null; }
    const { rows: [wo] } = await client.query(
      `INSERT INTO fb_stock_writeoffs (organization_id, writeoff_date, reason, notes, created_by, total_amount, status, confirmed_at, order_id)
       VALUES ($1, CURRENT_DATE, 'auto_sale', $2, $3, 0, 'confirmed', NOW(), $4) RETURNING id`,
      [orgId, `Авто-списання по замовленню ${label}`, userId, orderId]);
    let total = 0;
    const shortages: Array<{ ingredient_id: number; name: string; stock: number }> = [];
    for (const n of merged.values()) {
      const lineTotal = n.quantity * n.costPerUnit;
      total += lineTotal;
      await client.query(
        `INSERT INTO fb_stock_writeoff_items (writeoff_id, ingredient_id, quantity, unit, cost_per_unit, total_cost, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [wo.id, n.ingredientId, round(n.quantity), n.unit, n.costPerUnit, round(lineTotal, 2), `Авто: ${[...n.dishes].join(", ")}`.slice(0, 500)]);
      const after = await takeStock(client, orgId, n.ingredientId, n.quantity);
      if (after && after.stock < 0) shortages.push({ ingredient_id: n.ingredientId, name: after.name, stock: round(after.stock, 3) });
    }
    await client.query(`UPDATE fb_stock_writeoffs SET total_amount = $1 WHERE id = $2`, [round(total, 2), wo.id]);
    await client.query("COMMIT");
    return { writeoffId: wo.id, lines: merged.size, totalCost: round(total, 2), shortages, warnings: [...new Set(warnings)] };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ─── Stop list ──────────────────────────────────────────────────────────────

/** Lifts stops whose `stop_until` passed. */
export async function releaseExpiredStops(db: Db, orgId: number) {
  await db.query(
    `UPDATE fb_items SET is_stop_list = false, stop_reason = NULL, stop_source = NULL, stop_until = NULL, stopped_at = NULL
      WHERE organization_id = $1 AND is_stop_list = true AND stop_until IS NOT NULL AND stop_until <= NOW()`, [orgId]);
}

/** Why an item cannot be sold now (stop list or no portions left), or null. */
export async function stopListBlock(db: Db, orgId: number, itemId: number, qty: number): Promise<string | null> {
  const { rows: [it] } = await db.query(
    `SELECT name, is_stop_list, stop_reason, stop_until, portions_left FROM fb_items WHERE id = $1 AND organization_id = $2`, [itemId, orgId]);
  if (!it) return null;
  const stopActive = it.is_stop_list === true && (!it.stop_until || new Date(it.stop_until) > new Date());
  if (stopActive) return `«${it.name}» у стоп-листі${it.stop_reason ? `: ${it.stop_reason}` : ""}`;
  if (it.portions_left !== null && it.portions_left !== undefined && Number(it.portions_left) < qty) {
    return Number(it.portions_left) <= 0 ? `«${it.name}» закінчилась` : `«${it.name}»: залишилось лише ${it.portions_left} пор.`;
  }
  return null;
}

/** Counts sold portions of a limited item down and stops it at zero. Call inside the order transaction. */
export async function takePortions(db: Db, orgId: number, itemId: number, qty: number) {
  await db.query(
    `UPDATE fb_items SET portions_left = GREATEST(portions_left - $1, 0),
            is_stop_list = CASE WHEN portions_left - $1 <= 0 THEN true ELSE is_stop_list END,
            stop_reason = CASE WHEN portions_left - $1 <= 0 THEN 'Закінчились порції' ELSE stop_reason END,
            stop_source = CASE WHEN portions_left - $1 <= 0 THEN 'limit' ELSE stop_source END,
            stopped_at = CASE WHEN portions_left - $1 <= 0 THEN NOW() ELSE stopped_at END
      WHERE id = $2 AND organization_id = $3 AND portions_left IS NOT NULL`, [qty, itemId, orgId]);
}

/**
 * Automatic stop list by stock: a dish goes on the stop list when one portion
 * needs more of an ingredient than is in stock, and comes back by itself after
 * a receipt. Manual stops are never touched. Off unless enabled in settings.
 */
export async function refreshAutoStopList(db: Db, orgId: number) {
  const settings = await getCostingSettings(db, orgId);
  if (!settings.auto_stop_list) return { enabled: false, stopped: [] as string[], released: [] as string[] };
  const { rows: items } = await db.query(
    `SELECT id, name, is_stop_list, stop_source FROM fb_items
      WHERE organization_id = $1 AND is_available = true AND (is_stop_list = false OR stop_source = 'auto')`, [orgId]);
  const { rows: stockRows } = await db.query(
    `SELECT id, name, current_stock FROM fb_ingredients WHERE organization_id = $1 AND is_active = true`, [orgId]);
  const stock = new Map(stockRows.map((r: any) => [Number(r.id), { name: r.name as string, qty: num(r.current_stock) }]));
  const stopped: string[] = [], released: string[] = [];
  for (const it of items) {
    const needs = await itemNeeds(db, orgId, Number(it.id), 1);
    if (!needs.size) continue;
    const missing = [...needs.values()].filter(n => (stock.get(n.ingredientId)?.qty ?? 0) + 1e-9 < n.quantity).map(n => n.name);
    if (missing.length && !it.is_stop_list) {
      await db.query(
        `UPDATE fb_items SET is_stop_list = true, stop_source = 'auto', stop_reason = $1, stopped_at = NOW(), stop_until = NULL
          WHERE id = $2 AND organization_id = $3`, [`Закінчилось: ${missing.slice(0, 3).join(", ")}`, it.id, orgId]);
      stopped.push(it.name);
    } else if (!missing.length && it.is_stop_list && it.stop_source === "auto") {
      await db.query(
        `UPDATE fb_items SET is_stop_list = false, stop_source = NULL, stop_reason = NULL, stopped_at = NULL
          WHERE id = $1 AND organization_id = $2`, [it.id, orgId]);
      released.push(it.name);
    }
  }
  return { enabled: true, stopped, released };
}
