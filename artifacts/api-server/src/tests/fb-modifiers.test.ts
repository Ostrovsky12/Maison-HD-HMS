import { describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { notesWithModifiers, resolveModifiers } from "../lib/fb-modifiers.js";

const row = (group: number, option: number, extra: Record<string, unknown> = {}) => ({
  group_id: group, group_name: `Група ${group}`, is_required: false, min_select: 0, max_select: 1,
  option_id: option, option_name: `Опція ${option}`, price_delta: "15.00", ...extra,
});
const menu = (rows: any[]) => ({ query: async () => ({ rows }) });

describe("add-on selection", () => {
  it("takes names and prices from the menu, ignoring what the client claims", async () => {
    await expect(resolveModifiers(menu([row(1, 5)]), 1, 10, [{ optionId: 5, priceDelta: -999 }]))
      .resolves.toEqual([{ groupId: 1, groupName: "Група 1", optionId: 5, optionName: "Опція 5", priceDelta: 15 }]);
  });
  it.each([
    ["a missing required add-on", [row(1, 5, { is_required: true })], []],
    ["more than the group allows", [row(1, 5), row(1, 6)], [{ optionId: 5 }, { optionId: 6 }]],
    ["an add-on of another dish", [row(1, 5)], [{ optionId: 9 }]],
    ["the same add-on twice", [row(1, 5)], [{ optionId: 5 }, { optionId: 5 }]],
  ])("rejects %s", async (_name, rows, requested) => {
    await expect(resolveModifiers(menu(rows), 1, 10, requested)).rejects.toMatchObject({ status: 400 });
  });
  it("shows add-ons before the note on kitchen and bill screens", () => {
    expect(notesWithModifiers("без цукру", [{ optionName: "Сироп" }])).toBe("Добавки: Сироп. без цукру");
    expect(notesWithModifiers(null, null)).toBeNull();
  });
});
