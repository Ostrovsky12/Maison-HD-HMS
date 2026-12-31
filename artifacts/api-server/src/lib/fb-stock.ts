/**
 * Writes off ingredients for a paid bill: recipe cards or dish tech cards,
 * directly linked goods, and the chosen add-ons. Runs in one transaction, so
 * the stock never ends up half written off.
 */
import { pool } from "@workspace/db";
import type { Database } from "./fb-settlement.js";

const UNIT_CONVERSIONS: Record<string, Record<string, number>> = {
  "г": { "кг": 0.001 },
  "кг": { "г": 1000 },
  "мл": { "л": 0.001 },
  "л": { "мл": 1000 },
};

interface Line {
  ingredientId: number;
  /** Amount per one sold portion, in `unit`. */
  perPortion: number;
  unit: string | null;
}

export async function deductStockForOrder(
  orgId: number,
  orderId: number,
  receiptNumber: string,
  userId: number | null,
  database: Database = pool as unknown as Database,
) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderItems } = await client.query(
      `SELECT item_id, quantity, name, modifiers FROM fb_order_items
        WHERE order_id = $1 AND organization_id = $2 AND status <> 'cancelled'`,
      [orderId, orgId],
    );

    const totals = new Map<number, { quantity: number; unit: string; cost: number; names: Set<string> }>();
    const skipped: string[] = [];

    for (const sold of orderItems) {
      if (!sold.item_id) continue;
      const lines: Line[] = [];

      const recipe = (await client.query(
        `SELECT id, yield_quantity FROM fb_recipe_cards
          WHERE menu_item_id = $1 AND organization_id = $2 AND is_active = true
          ORDER BY id LIMIT 1`,
        [sold.item_id, orgId],
      )).rows[0];

      if (recipe) {
        const yieldQuantity = Number(recipe.yield_quantity) || 1;
        const { rows } = await client.query(
          // Gross weight leaves the warehouse; net is what reaches the plate.
          `SELECT ingredient_id, COALESCE(NULLIF(gross_quantity, 0), net_quantity) AS quantity, unit
             FROM fb_recipe_card_items WHERE recipe_id = $1`,
          [recipe.id],
        );
        for (const row of rows) {
          lines.push({ ingredientId: row.ingredient_id, perPortion: Number(row.quantity) / yieldQuantity, unit: row.unit });
        }
      } else {
        const item = (await client.query(
          "SELECT item_type, tech_card, ingredient_id FROM fb_items WHERE id = $1 AND organization_id = $2",
          [sold.item_id, orgId],
        )).rows[0];
        if (Array.isArray(item?.tech_card) && item.tech_card.length && item.item_type !== "goods") {
          for (const line of item.tech_card) {
            lines.push({ ingredientId: line.ingredient_id, perPortion: Number(line.brutto), unit: line.unit || "г" });
          }
        } else if (item?.ingredient_id) {
          // Ready-made goods: one sale is one warehouse unit.
          lines.push({ ingredientId: item.ingredient_id, perPortion: 1, unit: null });
        }
      }

      // Add-ons are written off on top of the dish, however the dish itself is described.
      const optionIds = (Array.isArray(sold.modifiers) ? sold.modifiers : [])
        .map((m: any) => Number(m?.optionId))
        .filter((id: number) => Number.isSafeInteger(id) && id > 0);
      if (optionIds.length) {
        const { rows: options } = await client.query(
          `SELECT mo.tech_card FROM fb_modifier_options mo
             JOIN fb_modifier_groups g ON g.id = mo.group_id
            WHERE mo.id = ANY($1::int[]) AND g.item_id = $2 AND g.organization_id = $3`,
          [optionIds, sold.item_id, orgId],
        );
        for (const option of options) {
          for (const line of Array.isArray(option.tech_card) ? option.tech_card : []) {
            lines.push({ ingredientId: line.ingredient_id, perPortion: Number(line.brutto), unit: line.unit || "г" });
          }
        }
      }

      for (const line of lines) {
        if (!line.ingredientId || !(line.perPortion > 0)) continue;
        const ingredient = (await client.query(
          "SELECT name, unit, cost_per_unit FROM fb_ingredients WHERE id = $1 AND organization_id = $2",
          [line.ingredientId, orgId],
        )).rows[0];
        if (!ingredient) continue;
        const factor = !line.unit || line.unit === ingredient.unit ? 1 : UNIT_CONVERSIONS[line.unit]?.[ingredient.unit];
        if (!factor) {
          // Guessing would corrupt the stock (e.g. grams taken as pieces).
          skipped.push(`${ingredient.name}: ${line.unit} → ${ingredient.unit}`);
          continue;
        }
        const total = totals.get(Number(line.ingredientId))
          ?? { quantity: 0, unit: ingredient.unit, cost: Number(ingredient.cost_per_unit) || 0, names: new Set<string>() };
        total.quantity += line.perPortion * factor * Number(sold.quantity);
        total.names.add(sold.name);
        totals.set(Number(line.ingredientId), total);
      }
    }

    if (!totals.size && !skipped.length) {
      await client.query("COMMIT");
      return null;
    }

    const problems = [...new Set(skipped)];
    const writeoffId = (await client.query(
      `INSERT INTO fb_stock_writeoffs (organization_id, writeoff_date, reason, notes, created_by, total_amount)
       VALUES ($1, CURRENT_DATE, 'auto_sale', $2, $3, 0) RETURNING id`,
      [
        orgId,
        `Авто-списання по замовленню ${receiptNumber}`
          + (problems.length ? `. Не списано через несумісні одиниці: ${problems.join("; ")}` : ""),
        userId,
      ],
    )).rows[0].id;

    let totalCost = 0;
    // Stable order keeps two simultaneous payments from deadlocking on ingredients.
    for (const [ingredientId, d] of [...totals].sort((a, b) => a[0] - b[0])) {
      const lineTotal = d.quantity * d.cost;
      totalCost += lineTotal;
      await client.query(
        `INSERT INTO fb_stock_writeoff_items (writeoff_id, ingredient_id, quantity, unit, cost_per_unit, total_cost, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [writeoffId, ingredientId, d.quantity, d.unit, d.cost, lineTotal, `Авто: ${[...d.names].join(", ")}`],
      );
      await client.query(
        `UPDATE fb_ingredients SET current_stock = GREATEST(0, current_stock - $1), updated_at = NOW()
          WHERE id = $2 AND organization_id = $3`,
        [d.quantity, ingredientId, orgId],
      );
    }
    await client.query("UPDATE fb_stock_writeoffs SET total_amount = $1 WHERE id = $2", [totalCost, writeoffId]);
    await client.query("COMMIT");
    return { writeoffId, lines: totals.size, totalCost, skipped: problems };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
