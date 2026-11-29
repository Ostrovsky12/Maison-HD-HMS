import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { commitOrderExcise, ensureExciseSchema, parseExciseStamp, resolveOrderExcise, upsertStamp } from "../lib/excise.js";

/**
 * Bottle opening, cocktails and whole-bottle sales against real PostgreSQL:
 * which stamps and УКТЗЕД each receipt line gets, and what staff must scan.
 */
describe.skipIf(process.env.EXCISE_DB_TEST !== "1")("excise stamps with PostgreSQL", () => {
  const schema = `test_excise_${randomUUID().replaceAll("-", "")}`;
  let pool: any;
  let client: any;
  const db = { query: (text: string, values?: unknown[]) => client.query(text, values) };

  beforeAll(async () => {
    const { Pool } = createRequire(new URL("../../../../lib/db/package.json", import.meta.url))("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 3000 });
    client = await pool.connect();
    await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
    await client.query(`
      CREATE TABLE fb_ingredients(id serial PRIMARY KEY, organization_id int, name text, unit text, category text,
        is_active boolean DEFAULT true, current_stock numeric DEFAULT 0);
      CREATE TABLE fb_stock_receipt_items(id serial PRIMARY KEY, receipt_id int);
      CREATE TABLE fb_items(id serial PRIMARY KEY, organization_id int, name text, is_alcohol boolean DEFAULT false,
        uktzed_code text, item_type text DEFAULT 'dish', tech_card jsonb, ingredient_id int);
      CREATE TABLE fb_recipe_cards(id serial PRIMARY KEY, organization_id int, menu_item_id int, yield_quantity numeric DEFAULT 1, is_active boolean DEFAULT true);
      CREATE TABLE fb_recipe_card_items(id serial PRIMARY KEY, recipe_id int, ingredient_id int, net_quantity numeric, unit text);
      CREATE TABLE fb_orders(id serial PRIMARY KEY, organization_id int, status text DEFAULT 'open');
      CREATE TABLE fb_order_items(id serial PRIMARY KEY, organization_id int, order_id int, item_id int, name text,
        quantity numeric DEFAULT 1, status text DEFAULT 'pending');
      CREATE TABLE fb_config_settings(id serial PRIMARY KEY, organization_id int, section text, data jsonb);`);
    await ensureExciseSchema(db);
  });
  afterAll(async () => {
    if (!pool) return;
    try { await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await client.query(`TRUNCATE fb_ingredients, fb_items, fb_recipe_cards, fb_recipe_card_items, fb_orders, fb_order_items,
      fb_excise_stamp_uses, fb_excise_stamps RESTART IDENTITY CASCADE`);
    await client.query(`
      INSERT INTO fb_ingredients(organization_id, name, unit, is_excise, uktzed_code, alcohol_volume_pct) VALUES
        (1, 'Джин Beefeater', 'л', true, '220850', 40),
        (1, 'Тонік', 'л', false, NULL, NULL),
        (1, 'Вино Мерло (пляшка)', 'пляш', true, '220421', 13);
      INSERT INTO fb_items(organization_id, name, is_alcohol, uktzed_code, item_type, tech_card, ingredient_id) VALUES
        (1, 'Джин-тонік', false, NULL, 'dish', '[{"ingredient_id":1,"brutto":50,"unit":"мл"},{"ingredient_id":2,"brutto":150,"unit":"мл"}]', NULL),
        (1, 'Мерло, пляшка', true, NULL, 'goods', NULL, 3),
        (1, 'Ром Bacardi міні', true, '2208401100', 'goods', NULL, NULL),
        (1, 'Лимонад', false, NULL, 'dish', NULL, NULL);
      INSERT INTO fb_orders(organization_id) VALUES (1);
      INSERT INTO fb_order_items(organization_id, order_id, item_id, name, quantity) VALUES
        (1, 1, 1, 'Джин-тонік', 2), (1, 1, 2, 'Мерло, пляшка', 1), (1, 1, 3, 'Ром Bacardi міні', 2), (1, 1, 4, 'Лимонад', 1);`);
  });

  it("lists what to scan, then binds opened bottles and whole-bottle stamps to receipt lines", async () => {
    let excise = await resolveOrderExcise(db, 1, 1);
    expect(excise.complete).toBe(false);
    expect(excise.lines.map(l => l.name)).toEqual(["Джин-тонік", "Мерло, пляшка", "Ром Bacardi міні"]);
    const gt = excise.lines[0];
    expect(gt).toMatchObject({ mode: "pour", uktzed: "220850", uktzedSource: "ingredient" });
    expect(gt.missing).toEqual([{ type: "open_bottle", ingredientId: 1, ingredientName: "Джин Beefeater" }]);
    expect(excise.lines[1]).toMatchObject({ mode: "unit", uktzed: "220421" });
    expect(excise.lines[1].missing[0]).toMatchObject({ type: "unit_stamps", required: 1, scanned: 0 });
    expect(excise.lines[2]).toMatchObject({ mode: "unit", uktzed: "2208401100" });
    expect(excise.lines[2].missing[0]).toMatchObject({ type: "unit_stamps", required: 2 });

    // Bartender opens a gin bottle once.
    const gin = await upsertStamp(db, 1, parseExciseStamp("ДЖИН000001")!, "ДЖИН000001", { ingredientId: 1 });
    await client.query(`UPDATE fb_excise_stamps SET status = 'open', opened_at = now() WHERE id = $1`, [gin.id]);
    // Cashier scans the wine bottle and two beers.
    for (const [label, orderItemId] of [["ВИНО000001", 2], ["РОМА000001", 3], ["РОМА000002", 3]] as const) {
      const stamp = await upsertStamp(db, 1, parseExciseStamp(label)!, label, {});
      await client.query(`INSERT INTO fb_excise_stamp_uses(organization_id, stamp_id, order_id, order_item_id, use_kind) VALUES (1,$1,1,$2,'unit')`, [stamp.id, orderItemId]);
    }

    excise = await resolveOrderExcise(db, 1, 1);
    expect(excise.complete).toBe(true);
    expect(excise.lines[0].labels).toEqual(["ДЖИН000001"]);
    expect(excise.lines[1].labels).toEqual(["ВИНО000001"]);
    expect(excise.lines[2].labels).toEqual(["РОМА000001", "РОМА000002"]);

    await commitOrderExcise(db, 1, 1, excise, 5);
    const { rows } = await client.query(`SELECT label, status FROM fb_excise_stamps ORDER BY label`);
    expect(rows).toEqual([
      { label: "ВИНО000001", status: "sold" },
      { label: "ДЖИН000001", status: "open" },
      { label: "РОМА000001", status: "sold" },
      { label: "РОМА000002", status: "sold" },
    ]);
    const { rows: uses } = await client.query(`SELECT use_kind, status FROM fb_excise_stamp_uses WHERE stamp_id = $1`, [gin.id]);
    expect(uses).toEqual([{ use_kind: "pour", status: "sold" }]);
  });

  it("asks for the next bottle once the open one is finished", async () => {
    const gin = await upsertStamp(db, 1, parseExciseStamp("ДЖИН000001")!, "ДЖИН000001", { ingredientId: 1 });
    await client.query(`UPDATE fb_excise_stamps SET status = 'finished' WHERE id = $1`, [gin.id]);
    const excise = await resolveOrderExcise(db, 1, 1);
    expect(excise.lines[0].missing).toEqual([{ type: "open_bottle", ingredientId: 1, ingredientName: "Джин Beefeater" }]);
  });

  it("keeps УКТЗЕД but asks no stamp for beer, and flags a cocktail with no alcohol ingredient", async () => {
    await client.query(`
      INSERT INTO fb_ingredients(organization_id, name, unit, is_excise, uktzed_code) VALUES (1, 'Пиво розливне', 'л', true, '220300');
      INSERT INTO fb_items(organization_id, name, is_alcohol, item_type, tech_card) VALUES
        (1, 'Пиво 0,5', true, 'dish', '[{"ingredient_id":4,"brutto":500,"unit":"мл"}]'),
        (1, 'Мохіто', true, 'dish', '[{"ingredient_id":2,"brutto":100,"unit":"мл"}]');
      INSERT INTO fb_orders(organization_id) VALUES (1);
      INSERT INTO fb_order_items(organization_id, order_id, item_id, name, quantity) VALUES (1, 2, 5, 'Пиво 0,5', 3), (1, 2, 6, 'Мохіто', 1);`);
    const excise = await resolveOrderExcise(db, 1, 2);
    expect(excise.lines[0]).toMatchObject({ name: "Пиво 0,5", uktzed: "220300", labels: [], missing: [] });
    expect(excise.lines[1].missing.map(m => m.type)).toEqual(["uktzed", "tech_card"]);
  });

  it("uses a recipe card and the item's own УКТЗЕД when set", async () => {
    await client.query(`UPDATE fb_items SET uktzed_code = '2208509100', tech_card = NULL WHERE id = 1`);
    await client.query(`INSERT INTO fb_recipe_cards(organization_id, menu_item_id, yield_quantity) VALUES (1, 1, 1);
      INSERT INTO fb_recipe_card_items(recipe_id, ingredient_id, net_quantity, unit) VALUES (1, 1, 0.05, 'л')`);
    const excise = await resolveOrderExcise(db, 1, 1);
    expect(excise.lines[0]).toMatchObject({ uktzed: "2208509100", uktzedSource: "item", mode: "pour" });
  });
});
