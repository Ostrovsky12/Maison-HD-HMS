/**
 * Add-ons chosen for a dish. Names and prices always come from the menu; the
 * client sends only option ids. Required groups apply to guests and staff alike.
 */
import { SettlementError } from "./fb-settlement.js";

export interface ChosenModifier {
  groupId: number;
  groupName: string;
  optionId: number;
  optionName: string;
  priceDelta: number;
}

type Query = { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> };

export async function resolveModifiers(client: Query, orgId: number, itemId: number, requested: unknown) {
  const ids = (Array.isArray(requested) ? requested : []).map((m: any) => Number(m?.optionId));
  if (new Set(ids).size !== ids.length || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new SettlementError(400, "Некоректна добавка. Оновіть меню.");
  }
  const { rows } = await client.query(
    `SELECT g.id AS group_id, g.name AS group_name, g.is_required, g.min_select, g.max_select,
            mo.id AS option_id, mo.name AS option_name, mo.price_delta
       FROM fb_modifier_groups g
       JOIN fb_modifier_options mo ON mo.group_id = g.id AND mo.is_available IS NOT FALSE
      WHERE g.item_id = $1 AND g.organization_id = $2
      ORDER BY g.sort_order, mo.sort_order`,
    [itemId, orgId],
  );
  const chosen = rows.filter((r) => ids.includes(Number(r.option_id)));
  if (chosen.length !== ids.length) throw new SettlementError(400, "Добавка недоступна. Оновіть меню.");

  for (const groupId of new Set(rows.map((r) => r.group_id))) {
    const options = rows.filter((r) => r.group_id === groupId);
    const group = options[0];
    const count = chosen.filter((r) => r.group_id === groupId).length;
    // Never demand more than is currently available.
    const min = Math.min(options.length, Math.max(group.is_required ? 1 : 0, Number(group.min_select) || 0));
    const max = Number(group.max_select) > 0 ? Number(group.max_select) : Infinity;
    if (count < min) throw new SettlementError(400, `Оберіть добавку: ${group.group_name}.`);
    if (count > max) throw new SettlementError(400, `Забагато добавок у групі «${group.group_name}».`);
  }
  return chosen.map((r): ChosenModifier => ({
    groupId: r.group_id,
    groupName: r.group_name,
    optionId: r.option_id,
    optionName: r.option_name,
    priceDelta: Number(r.price_delta),
  }));
}

/** Kitchen and bill screens show notes, so add-ons are prefixed to them when reading. */
export function notesWithModifiers(notes: string | null | undefined, modifiers: unknown): string | null {
  const names = (Array.isArray(modifiers) ? modifiers : []).map((m: any) => m?.optionName).filter(Boolean);
  if (!names.length) return notes ?? null;
  return [`Добавки: ${names.join(", ")}`, notes].filter(Boolean).join(". ");
}
