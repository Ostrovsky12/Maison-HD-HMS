import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { deductStockForOrder } from "../lib/fb-stock.js";

// Runs on empty copies of the real table definitions in a throwaway schema.
describe.skipIf(process.env.FB_SETTLEMENT_DB_TEST !== "1")("stock write-off for a paid bill", () => {
  const schema = `test_stock_${randomUUID().replaceAll("-", "")}`;
  const tables = ["fb_order_items", "fb_items", "fb_recipe_cards", "fb_recipe_card_items", "fb_ingredients",
    "fb_modifier_groups", "fb_modifier_options", "fb_stock_writeoffs", "fb_stock_writeoff_items"];
  let pool: any, database: any;
  const sql = async (text: string) => {
    const client = await database.connect();
    try { return (await client.query(text)).rows; } finally { client.release(); }
  };
  beforeAll(async () => {
    const { Pool } = createRequire(new URL("../../../../lib/db/package.json", import.meta.url))("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 3000 });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    for (const t of tables) {
      await pool.query(`CREATE TABLE "${schema}".${t} (LIKE public.${t} INCLUDING DEFAULTS)`);
      await pool.query(`CREATE SEQUENCE "${schema}".${t}_seq START 1000`);
      await pool.query(`ALTER TABLE "${schema}".${t} ALTER COLUMN id SET DEFAULT nextval('"${schema}".${t}_seq')`);
      const required = await pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema=$1 AND table_name=$2 AND is_nullable='NO' AND column_default IS NULL AND column_name<>'id'`, [schema, t]);
      for (const c of required.rows) await pool.query(`ALTER TABLE "${schema}".${t} ALTER COLUMN "${c.column_name}" DROP NOT NULL`);
    }
    database = { connect: async () => {
      const client = await pool.connect(); await client.query(`SET search_path TO "${schema}", pg_catalog, public`);
      const release = client.release.bind(client);
      return { query: client.query.bind(client), release: () => { void client.query("RESET search_path").finally(release); } };
    }};
  }, 30_000);
  afterAll(async () => {
    if (!pool) return;
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); }
  });
  beforeEach(async () => {
    await sql(`TRUNCATE ${tables.map(t => `"${schema}".${t}`).join(",")}`);
    await sql(`INSERT INTO "${schema}".fb_ingredients(id,organization_id,name,unit,current_stock,cost_per_unit)
      VALUES (1,1,'Кава','кг',1,500),(2,1,'Молоко','л',10,40),(3,1,'Сироп','шт',5,10),(4,2,'Чуже','кг',9,1)`);
    // Item 10 has a recipe card, item 11 a tech card from the dish editor.
    await sql(`INSERT INTO "${schema}".fb_items(id,organization_id,name,item_type,tech_card)
      VALUES (10,1,'Лате','dish',NULL),(11,1,'Еспресо','dish','[{"ingredient_id":1,"brutto":10,"unit":"г"}]')`);
    await sql(`INSERT INTO "${schema}".fb_recipe_cards(id,organization_id,menu_item_id,yield_quantity,is_active) VALUES (1,1,10,1,true)`);
    await sql(`INSERT INTO "${schema}".fb_recipe_card_items(id,recipe_id,ingredient_id,gross_quantity,net_quantity,unit) VALUES (1,1,1,20,18,'г')`);
    await sql(`INSERT INTO "${schema}".fb_modifier_groups(id,organization_id,item_id,name) VALUES (1,1,10,'Добавки'),(2,2,10,'Чужі')`);
    await sql(`INSERT INTO "${schema}".fb_modifier_options(id,organization_id,group_id,name,tech_card) VALUES
      (1,1,1,'Молоко','[{"ingredient_id":2,"brutto":200,"unit":"мл"}]'),
      (2,1,1,'Сироп','[{"ingredient_id":3,"brutto":20,"unit":"мл"}]'),
      (3,2,2,'Чуже','[{"ingredient_id":4,"brutto":1,"unit":"кг"}]')`);
    await sql(`INSERT INTO "${schema}".fb_order_items(id,order_id,organization_id,item_id,name,quantity,status,modifiers) VALUES
      (1,1,1,10,'Лате',2,'served','[{"optionId":1},{"optionId":2},{"optionId":3}]'),
      (2,1,1,11,'Еспресо',1,'served',NULL),
      (3,1,1,11,'Еспресо',5,'cancelled',NULL)`);
  });
  const stock = async () => Object.fromEntries(
    (await sql(`SELECT id, current_stock::float AS s FROM "${schema}".fb_ingredients ORDER BY id`)).map((r: any) => [r.id, r.s]));

  it("writes off dishes and add-ons, skipping cancelled items, foreign options and impossible units", async () => {
    const result = await deductStockForOrder(1, 1, "R-1", 7, database);
    // Coffee: 2 × 20 g gross + 10 g. Milk: 2 × 200 ml.
    expect(await stock()).toEqual({ 1: 0.95, 2: 9.6, 3: 5, 4: 9 });
    expect(result).toMatchObject({ lines: 2, skipped: ["Сироп: мл → шт"] });
    expect((await sql(`SELECT notes FROM "${schema}".fb_stock_writeoffs`))[0].notes).toContain("несумісні одиниці");
  });
  it("leaves the stock untouched when any part of the write-off fails", async () => {
    const failing = { connect: async () => {
      const client = await database.connect();
      return { release: client.release, query: (text: string, values?: any[]) =>
        text.startsWith("UPDATE fb_stock_writeoffs") ? Promise.reject(new Error("boom")) : client.query(text, values) };
    }};
    await expect(deductStockForOrder(1, 1, "R-1", 7, failing)).rejects.toThrow("boom");
    expect(await stock()).toEqual({ 1: 1, 2: 10, 3: 5, 4: 9 });
    expect(await sql(`SELECT id FROM "${schema}".fb_stock_writeoffs`)).toEqual([]);
  });
});
