import { describe, expect, it } from "vitest";
import {
  isExciseUktzed, isStampExempt, isWholeUnit, normalizeUktzed, parseExciseStamp, pickLineUktzed, suggestUktzedByName,
} from "../lib/excise.js";
import { allocatePositiveFiscalItems, normalizeFiscalItems } from "../services/prro-orchestrator.js";
import { toPrroLine } from "../services/prro-engine.js";
import { buildCheckXml } from "../services/prro-xml.js";
import { validateAgainstOfficialDpsXsd } from "../services/prro-xsd.js";

describe("УКТЗЕД", () => {
  it("accepts only the lengths the DPS check schema allows", () => {
    expect(normalizeUktzed("2208 60 11 00")).toBe("2208601100");
    expect(normalizeUktzed("2208.60")).toBe("220860");
    expect(normalizeUktzed("2203")).toBe("2203");
    expect(normalizeUktzed("22086")).toBeNull();
    expect(normalizeUktzed("220860110")).toBeNull();
    expect(normalizeUktzed("горілка")).toBeNull();
    expect(normalizeUktzed("")).toBeNull();
  });

  it("recognises excise headings", () => {
    expect(isExciseUktzed("2208601100")).toBe(true);
    expect(isExciseUktzed("220300")).toBe(true);
    expect(isExciseUktzed("240220")).toBe(true);
    expect(isExciseUktzed("2202100000")).toBe(false); // soft drinks
  });

  it("suggests codes by product name", () => {
    expect(suggestUktzedByName("Горілка Nemiroff 0.5")[0].code).toBe("220860");
    expect(suggestUktzedByName("Віскі Jameson")[0].code).toBe("220830");
    expect(suggestUktzedByName("Вино ігристе Prosecco DOC")[0].code).toBe("220410");
    expect(suggestUktzedByName("Вермут Martini Bianco")[0].code).toBe("220510");
    expect(suggestUktzedByName("Пиво Оболонь світле")[0].code).toBe("220300");
    expect(suggestUktzedByName("Вино Мерло сухе червоне")[0].code).toBe("220421");
    expect(suggestUktzedByName("Вино розливне", { volumeL: 3 })[0].code).toBe("220422");
    expect(suggestUktzedByName("Текіла Olmeca")[0].code).toBe("220890");
  });

  it("does not match short keywords inside other words", () => {
    expect(suggestUktzedByName("Ginger ale").some(s => s.code === "220850")).toBe(false);
    expect(suggestUktzedByName("Кава американо")).toEqual([]);
  });

  it("gives a cocktail the code of its strongest spirit unless the item has its own", () => {
    const uses = [
      { ingredientId: 1, name: "Тонік", uktzed: null, alcoholPct: 0, quantity: 0.15, unit: "л", whole: false },
      { ingredientId: 2, name: "Джин", uktzed: "220850", alcoholPct: 40, quantity: 0.05, unit: "л", whole: false },
      { ingredientId: 3, name: "Вермут", uktzed: "220510", alcoholPct: 15, quantity: 0.03, unit: "л", whole: false },
    ];
    expect(pickLineUktzed(null, uses)).toEqual({ code: "220850", source: "ingredient" });
    expect(pickLineUktzed("2208 70", uses)).toEqual({ code: "220870", source: "item" });
  });
});

describe("excise stamps", () => {
  it("parses paper stamp series and number", () => {
    expect(parseExciseStamp("абвг 123456")).toEqual({ label: "АБВГ123456", kind: "paper", series: "АБВГ", number: "123456" });
    expect(parseExciseStamp("PNAA-000123")).toMatchObject({ label: "PNAA000123", kind: "paper" });
  });

  it("keeps electronic stamp values and strips control characters", () => {
    const parsed = parseExciseStamp("\u001d0104820000000000215ABCDEFGH\u001d93XyZ1");
    expect(parsed?.kind).toBe("electronic");
    expect(parsed?.label).toBe("0104820000000000215ABCDEFGH93XyZ1");
    expect(parsed!.label.length).toBeLessThanOrEqual(64);
  });

  it("rejects values that cannot be a stamp", () => {
    expect(parseExciseStamp("123")).toBeNull();
    expect(parseExciseStamp("")).toBeNull();
    expect(parseExciseStamp(null)).toBeNull();
  });

  it("does not ask stamps for beer and low-alcohol cider", () => {
    expect(isStampExempt("2203000100", "Пиво")).toBe(true);
    expect(isStampExempt("220600", "Сидр яблучний")).toBe(true);
    expect(isStampExempt("220600", "Медовуха", 12)).toBe(false);
    expect(isStampExempt("220860", "Горілка")).toBe(false);
  });

  it("treats bottles and pieces as whole units", () => {
    expect(isWholeUnit("пляш")).toBe(true);
    expect(isWholeUnit("шт")).toBe(true);
    expect(isWholeUnit("мл")).toBe(false);
    expect(isWholeUnit("л")).toBe(false);
  });
});

describe("excise data in the fiscal receipt", () => {
  it("keeps УКТЗЕД and stamps through normalization and allocation", () => {
    const items = normalizeFiscalItems([
      { name: "Джин-тонік", quantity: 2, unitPrice: 180, uktzed: "2208 50", exciseLabels: ["АБВГ123456", "АБВГ123456"], legalEntityId: 7 },
      { name: "Лимонад", quantity: 1, unitPrice: 90, legalEntityId: 7 },
    ]);
    expect(items[0].uktzed).toBe("220850");
    expect(items[0].exciseLabels).toEqual(["АБВГ123456"]);
    expect(items[1].exciseLabels).toBeUndefined();
    const allocated = allocatePositiveFiscalItems(items, 450);
    expect(allocated[0].exciseLabels).toEqual(["АБВГ123456"]);
  });

  it("rejects a stamp longer than the receipt field", () => {
    expect(() => normalizeFiscalItems([{ name: "Вино", amount: 100, exciseLabels: ["X".repeat(65)], legalEntityId: 1 }]))
      .toThrow("64");
  });

  it("writes UKTZED and EXCISELABELS into the DPS check XML", async () => {
    const line = toPrroLine({ name: "Горілка 50 мл", quantity: 1, unitPrice: 95, uktzed: "220860", exciseLabels: ["АБВГ123456"] },
      { vatPayer: false } as any, "fb_order");
    expect(line.uktzed).toBe("220860");
    const bad = toPrroLine({ name: "x", quantity: 1, unitPrice: 1, uktzed: "22086" }, { vatPayer: false } as any, "fb_order");
    expect(bad.uktzed).toBeNull();
    const xml = buildCheckXml({
      kind: "sale",
      header: {
        uid: "f32ee0ef-f8ee-46bd-9943-881af3f982f5", sellerTaxId: "12345678", sellerName: "ТОВ «Мезон»",
        pointName: "Бар", pointAddress: "Київ, вул. Сонячна, 1", occurredAt: new Date("2026-11-29T09:10:11Z"),
        localNumber: 8, cashDeskNumber: "1", fiscalNumber: "4000123456", cashierName: "Іваненко І.І.",
      },
      total: 95,
      lines: [{ ...line, letters: null }],
      payments: [{ code: 0, name: "ГОТІВКА", sum: 95 }],
    } as any);
    expect(xml).toContain("<UKTZED>220860</UKTZED>");
    await expect(validateAgainstOfficialDpsXsd(xml, "sale")).resolves.toBeUndefined();
    expect(xml).toContain("<EXCISELABELS><ROW ROWNUM=\"1\"><EXCISELABEL>АБВГ123456</EXCISELABEL></ROW></EXCISELABELS>");
  });
});
