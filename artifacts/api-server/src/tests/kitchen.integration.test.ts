import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  computeRecipeCost, deductOrderStock, ensureKitchenSchema, itemNeeds, recalcForIngredients, recalcRecipe,
  refreshAutoStopList, resetKitchenSchemaCache, stopListBlock, takePortions,
} from "../lib/kitchen.js";
import { ensureHaccpSchema, ingestReading, resetHaccpSchemaCache, taskStatuses } from "../lib/haccp.js";

/**
 * Tech-card costing, sale deduction, stop list and HACCP temperature tracking
 * against real PostgreSQL in a throw-away schema (KITCHEN_DB_TEST=1, DATABASE_URL).
 */
describe.skipIf(process.env.KITCHEN_DB_TEST !== "1")("kitchen with PostgreSQL", () => {
  const schema = `test_kitchen_${randomUUID().replaceAll("-", "")}`;
  let pool: any;
  let client: any;
  const db = { query: (text: string, values?: unknown[]) => client.query(text, values) };
  const fakePool = { connect: async () => ({ query: db.query, release: () => {} }) };

  beforeAll(async () => {
    const { Pool } = createRequire(new URL("../../../../lib/db/package.json", import.meta.url))("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3000 });
    client = await pool.connect();
    await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
    // Legacy tables that exist before the kitchen schema (owned by other modules).
    await client.query(`
      CREATE TABLE users(id serial PRIMARY KEY, name text, organization_id int, role text, is_active boolean DEFAULT true);
      CREATE TABLE fb_items(id serial PRIMARY KEY, organization_id int, name text, price numeric DEFAULT 0, is_available boolean DEFAULT true,
        item_type text DEFAULT 'dish', tech_card jsonb, ingredient_id int, updated_at timestamp DEFAULT now());
      CREATE TABLE fb_order_items(id serial PRIMARY KEY, organization_id int, order_id int, item_id int, name text,
        quantity numeric DEFAULT 1, status text DEFAULT 'pending', modifiers jsonb, created_at timestamp DEFAULT now());
      CREATE TABLE fb_modifier_options(id serial PRIMARY KEY, organization_id int, tech_card jsonb);
      CREATE TABLE fb_config_settings(id serial PRIMARY KEY, organization_id int, section text, data jsonb, updated_at timestamp DEFAULT now(),
        UNIQUE (organization_id, section));
      -- Legacy recipe item table with the old single loss column and NOT NULL ingredient.
      CREATE TABLE fb_recipe_card_items(id serial PRIMARY KEY, recipe_id int NOT NULL, ingredient_id int NOT NULL,
        gross_quantity numeric, net_quantity numeric, unit text, loss_pct numeric DEFAULT 0, notes text);`);
    resetKitchenSchemaCache();
    resetHaccpSchemaCache();
    await ensureKitchenSchema(db);
    await ensureHaccpSchema(db);
  });
  afterAll(async () => {
    if (!pool) return;
    try { await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await client.query(`TRUNCATE fb_items, fb_order_items, fb_modifier_options, fb_config_settings, fb_ingredients, fb_recipe_cards,
      fb_recipe_card_items, fb_stock_writeoffs, fb_stock_writeoff_items, fb_stock_batches, haccp_equipment, haccp_readings, haccp_logs,
      haccp_corrective_actions, haccp_tasks RESTART IDENTITY CASCADE`);
    await client.query(`
      INSERT INTO fb_ingredients(organization_id, name, unit, cost_per_unit, current_stock) VALUES
        (1, 'Картопля', 'кг', 20, 10),       -- 1
        (1, 'Вершки 33%', 'л', 100, 2),      -- 2
        (1, 'Пармезан', 'кг', 400, 1),       -- 3
        (1, 'Сіль', 'кг', 10, 5),            -- 4
        (2, 'Чужий інгредієнт', 'кг', 1, 100); -- 5 (other venue)
      -- Соус (н/ф): вихід 1 кг
      INSERT INTO fb_recipe_cards(organization_id, name, yield_quantity, yield_unit, is_semi_finished) VALUES (1, 'Соус вершковий', 1, 'кг', true);
      INSERT INTO fb_items(organization_id, name, price) VALUES (1, 'Картопля з соусом', 150), (1, 'Фрі (меню-техкарта)', 90);
      -- Страва: 10 порцій
      INSERT INTO fb_recipe_cards(organization_id, name, yield_quantity, yield_unit, menu_item_id, output_weight) VALUES (1, 'Картопля з соусом', 10, 'пор', 1, 250);
      INSERT INTO fb_recipe_card_items(recipe_id, ingredient_id, semi_recipe_id, gross_quantity, unit, cold_loss_pct, hot_loss_pct) VALUES
        (1, 2, NULL, 800, 'мл', 0, 0),
        (1, 3, NULL, 200, 'г', 0, 0);`);
    // semi-finished line: ingredient_id NULL is allowed after the migration
    await client.query(`INSERT INTO fb_recipe_card_items(recipe_id, ingredient_id, semi_recipe_id, gross_quantity, unit, cold_loss_pct, hot_loss_pct) VALUES
        (2, 1, NULL, 2000, 'г', 25, 10),
        (2, NULL, 1, 1000, 'г', 0, 0)`);
    await client.query(`UPDATE fb_items SET tech_card = '[{"ingredient_id":1,"brutto":200,"unit":"г","waste_pct":20},{"ingredient_id":5,"brutto":10,"unit":"г"}]' WHERE id = 2`);
  });

  it("costs tech cards from brutto with unit conversion, yield division and semi-finished goods", async () => {
    const sauce = await computeRecipeCost(db, 1, 1);
    // 0.8 л × 100 + 0.2 кг × 400 = 160 ₴ per 1 кг of sauce
    expect(sauce!.cost_per_portion).toBe(160);
    const dish = await computeRecipeCost(db, 1, 2);
    // (2 кг × 20 = 40) + (1 кг соусу × 160) = 200 per 10 portions → 20 ₴ per portion
    expect(dish!.batch_cost).toBe(200);
    expect(dish!.cost_per_portion).toBe(20);
    const potato = dish!.lines.find(l => l.ingredient_id === 1)!;
    expect([potato.gross, potato.net, potato.output, potato.stock_qty]).toEqual([2000, 1500, 1350, 2]);
    // Output: (1350 + 1000) / 10 = 235 г vs declared 250 г → within 5%? 6% off → warning
    expect(dish!.warnings.some(w => w.includes("Вихід"))).toBe(true);
  });

  it("stores the cost on the card and the menu item, and refreshes after a price change", async () => {
    await recalcRecipe(db, 1, 1);
    const { rows: [item] } = await db.query(`SELECT cost_price FROM fb_items WHERE id = 1`);
    expect(Number(item.cost_price)).toBe(20);
    await db.query(`UPDATE fb_ingredients SET cost_per_unit = 500 WHERE id = 3`); // parmesan up
    await recalcForIngredients(db, 1, [3]);
    const { rows: [after] } = await db.query(`SELECT cost_price FROM fb_items WHERE id = 1`);
    // sauce = 80 + 100 = 180 → dish = (40 + 180) / 10 = 22
    expect(Number(after.cost_price)).toBe(22);
    // menu tech card (no warehouse card): brutto 200 г × 20 ₴/кг = 4 ₴; other venue's ingredient ignored
    await recalcForIngredients(db, 1, [1]);
    const { rows: [fries] } = await db.query(`SELECT cost_price FROM fb_items WHERE id = 2`);
    expect(Number(fries.cost_price)).toBe(4);
  });

  it("deducts brutto per portion once per order, without cancelled lines, with semi-finished expanded", async () => {
    await db.query(`INSERT INTO fb_order_items(organization_id, order_id, item_id, name, quantity, status) VALUES
      (1, 7, 1, 'Картопля з соусом', 2, 'served'), (1, 7, 1, 'Картопля з соусом', 5, 'cancelled'), (1, 7, 2, 'Фрі', 1, 'served')`);
    const r: any = await deductOrderStock(fakePool, 1, 7, null, "R-1");
    expect(r.duplicate).toBeUndefined();
    const { rows } = await db.query(`SELECT id, current_stock FROM fb_ingredients WHERE organization_id = 1 ORDER BY id`);
    const stock = Object.fromEntries(rows.map((x: any) => [x.id, Number(x.current_stock)]));
    // potato: 2 portions × 0.2 кг + fries 0.2 кг = 0.6 → 9.4; cream: 2 × 0.08 л → 1.84; parmesan 2 × 0.02 → 0.96
    expect(stock[1]).toBeCloseTo(9.4, 6);
    expect(stock[2]).toBeCloseTo(1.84, 6);
    expect(stock[3]).toBeCloseTo(0.96, 6);
    const again: any = await deductOrderStock(fakePool, 1, 7, null, "R-1");
    expect(again.duplicate).toBe(true);
    const { rows: [{ n }] } = await db.query(`SELECT COUNT(*)::int AS n FROM fb_stock_writeoffs WHERE order_id = 7 AND status = 'confirmed'`);
    expect(n).toBe(1);
  });

  it("blocks stop-listed and sold-out items and stops dishes when stock runs out", async () => {
    await db.query(`UPDATE fb_items SET is_stop_list = true, stop_reason = 'Немає гарніру' WHERE id = 2`);
    expect(await stopListBlock(db, 1, 2, 1)).toContain("Немає гарніру");
    await db.query(`UPDATE fb_items SET is_stop_list = true, stop_until = NOW() - interval '1 minute' WHERE id = 2`);
    expect(await stopListBlock(db, 1, 2, 1)).toBeNull(); // stop expired
    await db.query(`UPDATE fb_items SET is_stop_list = false, stop_until = NULL, portions_left = 2 WHERE id = 1`);
    expect(await stopListBlock(db, 1, 1, 3)).toContain("залишилось лише 2");
    await takePortions(db, 1, 1, 2);
    const { rows: [sold] } = await db.query(`SELECT is_stop_list, portions_left, stop_source FROM fb_items WHERE id = 1`);
    expect([sold.is_stop_list, sold.portions_left, sold.stop_source]).toEqual([true, 0, "limit"]);

    // automatic stop list is opt-in
    await db.query(`UPDATE fb_items SET is_stop_list = false, stop_source = NULL, portions_left = NULL`);
    await db.query(`UPDATE fb_ingredients SET current_stock = 0.01 WHERE id = 3`); // 10 г parmesan, a portion needs 20 г
    expect((await refreshAutoStopList(db, 1)).enabled).toBe(false);
    await db.query(`INSERT INTO fb_config_settings(organization_id, section, data) VALUES (1, 'costing', '{"auto_stop_list": true}')`);
    const r = await refreshAutoStopList(db, 1);
    expect(r.stopped).toEqual(["Картопля з соусом"]);
    await db.query(`UPDATE fb_ingredients SET current_stock = 1 WHERE id = 3`);
    expect((await refreshAutoStopList(db, 1)).released).toEqual(["Картопля з соусом"]);
  });

  it("needs for modifiers come from the venue's own options only", async () => {
    await db.query(`INSERT INTO fb_modifier_options(organization_id, tech_card) VALUES (1, '[{"ingredient_id":4,"brutto":5,"unit":"г"}]'), (2, '[{"ingredient_id":4,"brutto":999,"unit":"г"}]')`);
    const needs = await itemNeeds(db, 1, 2, 1, [1, 2]);
    expect(needs.get(4)?.quantity).toBeCloseTo(0.005, 6);
    expect(needs.has(5)).toBe(false);
  });

  it("raises a temperature alert only after the grace period, logs a corrective action and clears on recovery", async () => {
    const { rows: [eq] } = await db.query(
      `INSERT INTO haccp_equipment(organization_id, name, kind, min_temp, max_temp, sensor_key, alert_after_min)
       VALUES (1, 'Холодильник ГЦ', 'fridge', 0, 6, 'k', 15) RETURNING *`);
    const t0 = new Date("2026-11-29T08:00:00Z");
    const fresh = async () => (await db.query(`SELECT * FROM haccp_equipment WHERE id = $1`, [eq.id])).rows[0];
    await ingestReading(db, await fresh(), 4, null, "sensor", t0);
    let r = await ingestReading(db, await fresh(), 9, null, "sensor", new Date(t0.getTime() + 5 * 60_000)); // door opened
    expect(r.alert).toBe(false);
    r = await ingestReading(db, await fresh(), 9.5, null, "sensor", new Date(t0.getTime() + 21 * 60_000));
    expect(r.alert).toBe(true);
    const { rows: ca } = await db.query(`SELECT * FROM haccp_corrective_actions`);
    expect(ca).toHaveLength(1);
    expect(ca[0].problem).toContain("9.5");
    await ingestReading(db, await fresh(), 9.7, null, "sensor", new Date(t0.getTime() + 26 * 60_000));
    expect((await db.query(`SELECT * FROM haccp_corrective_actions`)).rows).toHaveLength(1); // one alert per excursion
    await ingestReading(db, await fresh(), 5, null, "sensor", new Date(t0.getTime() + 40 * 60_000));
    const after = await fresh();
    expect(after.excursion_started_at).toBeNull();
    const { rows: [{ n }] } = await db.query(`SELECT COUNT(*)::int AS n FROM haccp_readings`);
    expect(n).toBe(5);
  });

  it("reports scheduled tasks as done for the current period", async () => {
    await db.query(`INSERT INTO haccp_tasks(organization_id, title, frequency, due_time, last_done_at) VALUES
      (1, 'Дошки', 'daily', '00:00', NOW()), (1, 'Генеральне', 'weekly', '23:59', NULL)`);
    const t = await taskStatuses(db, 1);
    expect(t.find((x: any) => x.title === "Дошки").done).toBe(true);
    expect(t.find((x: any) => x.title === "Генеральне").done).toBe(false);
  });
});
