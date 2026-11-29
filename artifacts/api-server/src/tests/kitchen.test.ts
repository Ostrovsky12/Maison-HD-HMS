import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { convertQty, isVatPayerOn, normUnit, processLine, receiptUnitCost, seasonalLoss, unitFactor } from "../lib/kitchen.js";
import { decodeText, detectInvoiceFile, normalizeAiReceiptLine, readXlsxRows } from "../lib/invoice-files.js";
import { assessIncoming, inRange, parseSensorPayload } from "../lib/haccp.js";
import iconv from "iconv-lite";

describe("units", () => {
  it("converts kitchen units and refuses incompatible ones", () => {
    expect(unitFactor("г", "кг")).toBe(0.001);
    expect(unitFactor("кг", "г")).toBe(1000);
    expect(unitFactor("мл", "л")).toBe(0.001);
    expect(unitFactor("гр", "kg")).toBe(0.001);
    expect(unitFactor("шт", "кг")).toBeNull();
    expect(convertQty(500, "г", "кг")).toEqual({ qty: 0.5, ok: true });
    expect(convertQty(3, "шт", "кг")).toEqual({ qty: 3, ok: false });
    expect(normUnit("Кг.")).toBe("кг");
  });
});

describe("processing losses", () => {
  it("brutto → netto (cold) → output (heat)", () => {
    // 1000 г картоплі, 25% холодна обробка, 10% варіння → 750 г нетто, 675 г вихід
    expect(processLine(1000, 25, 10)).toEqual({ net: 750, output: 675 });
  });
  it("uses the seasonal norm for the date (wraps over New Year)", () => {
    const norms = [{ from: "09-01", to: "10-31", pct: 25 }, { from: "11-01", to: "12-31", pct: 30 }, { from: "01-01", to: "02-28", pct: 35 }, { from: "03-01", to: "08-31", pct: 40 }];
    expect(seasonalLoss(norms, 0, new Date("2026-09-15"))).toBe(25);
    expect(seasonalLoss(norms, 0, new Date("2027-01-10"))).toBe(35);
    expect(seasonalLoss(norms, 0, new Date("2027-05-10"))).toBe(40);
    expect(seasonalLoss([{ from: "11-01", to: "02-28", pct: 33 }], 20, new Date("2027-01-05"))).toBe(33);
    expect(seasonalLoss(null, 20)).toBe(20);
  });
});

describe("VAT costing mode", () => {
  it("keeps VAT in the cost for a non-payer and removes it for a payer", () => {
    expect(receiptUnitCost(120, 1, 20, false)).toBe(120);
    expect(receiptUnitCost(120, 1, 20, true)).toBe(100);
    expect(receiptUnitCost(180, 12, 20, true)).toBe(12.5); // pack 6×2 л for 180 ₴ with VAT → 12.50 ₴/л
  });
  it("switches on from the configured date", () => {
    const s = { vat_payer: true, vat_payer_from: "2027-01-01", auto_stop_list: false };
    expect(isVatPayerOn(s, "2026-12-31")).toBe(false);
    expect(isVatPayerOn(s, "2027-01-01")).toBe(true);
    expect(isVatPayerOn({ ...s, vat_payer: false }, "2027-06-01")).toBe(false);
    expect(isVatPayerOn({ ...s, vat_payer_from: null }, "2020-01-01")).toBe(true);
  });
});

describe("AI receipt lines", () => {
  it("repairs «litres with pack price» using the line total", () => {
    // 5 packs of 6×2 л for 180 ₴, AI returned 60 л but price per pack
    const l = normalizeAiReceiptLine({ name: "Вода 2л-6", quantity: 60, unit: "л", price_per_unit: 180, total_price: 900, conversion_factor: 12 });
    expect(l.quantity).toBe(5);
    expect(l.conversion_factor).toBe(12);
    expect(l.price_per_unit).toBe(180);
  });
  it("infers the pack factor when the AI gave base quantity without one", () => {
    const l = normalizeAiReceiptLine({ name: "Молоко 900г 10шт", quantity: 9, unit: "л", price_per_unit: 45, total_price: 450 });
    expect(l.quantity).toBe(10);
    expect(l.conversion_factor).toBe(0.9);
  });
  it("leaves consistent lines alone", () => {
    const l = normalizeAiReceiptLine({ name: "Картопля", quantity: 25, unit: "кг", price_per_unit: 18, total_price: 450, expiry_date: "31.12" });
    expect([l.quantity, l.conversion_factor, l.price_per_unit, l.expiry_date]).toEqual([25, 1, 18, null]);
  });
});

function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(content, "utf8"));
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(Buffer.byteLength(content), 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(Buffer.byteLength(content), 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe("invoice files", () => {
  it("reads the first sheet of an .xlsx with shared and inline strings", () => {
    const buf = zip({
      "xl/sharedStrings.xml": `<sst><si><t>Назва</t></si><si><t>Кількість</t></si><si><t>Борошно 2кг</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Ціна</t></is></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>95.5</v></c></row></sheetData></worksheet>`,
    });
    expect(detectInvoiceFile("xlsx", undefined, buf)).toBe("xlsx");
    expect(readXlsxRows(buf)).toEqual([["Назва", "Кількість", "Ціна"], ["Борошно 2кг", "", "95.5"]]);
  });
  it("detects PDF/XML and decodes Windows-1251 XML from M.E.Doc", () => {
    expect(detectInvoiceFile("pdf", "application/pdf", Buffer.from("%PDF-1.7 ..."))).toBe("pdf");
    const xml = iconv.encode(`<?xml version="1.0" encoding="windows-1251"?><DECLAR><RXXXXG3S ROWNUM="1">Молоко</RXXXXG3S></DECLAR>`, "win1251");
    expect(detectInvoiceFile("xml", undefined, xml)).toBe("xml");
    expect(decodeText(xml)).toContain("Молоко");
  });
});

describe("HACCP incoming control and sensors", () => {
  it("rejects expired goods and flags warm chilled goods", () => {
    const expired = assessIncoming({ id: 1, name: "Курка", expiry_date: "2026-11-27", storage_temp_max: 4 }, "2026-11-29");
    expect(expired.expired).toBe(true);
    const warm = assessIncoming({ id: 2, name: "Молоко", expiry_date: "2026-12-05", received_temp_c: 9, storage_temp_min: 2, storage_temp_max: 6 }, "2026-11-29");
    expect(warm.expired).toBe(false);
    expect(warm.deviation).toBe(true);
    expect(warm.problems[0]).toContain("вище норми");
    const ok = assessIncoming({ id: 3, name: "Борошно", expiry_date: "2027-05-01", storage_temp_min: 10, storage_temp_max: 25, received_temp_c: 18 }, "2026-11-29");
    expect(ok.deviation).toBe(false);
  });
  it("parses Shelly, Home Assistant / gateways and The Things Network payloads", () => {
    expect(parseSensorPayload({ temp: "3.6", hum: "71" }, null)).toEqual([{ temp: 3.6, humidity: 71, at: null }]);
    expect(parseSensorPayload({}, { temperature: -19.2 })[0].temp).toBe(-19.2);
    const ttn = parseSensorPayload({}, { received_at: "2026-11-29T08:00:00Z", uplink_message: { decoded_payload: { TempC_SHT: 5.1, Hum_SHT: 60 } } });
    expect(ttn[0]).toMatchObject({ temp: 5.1, humidity: 60 });
    expect(parseSensorPayload({}, { readings: [{ temp: 2 }, { temp: 999 }, { temp: 4, ts: 1764403200 }] }).length).toBe(2);
    expect(inRange({ min_temp: 0, max_temp: 6 }, 6.5)).toBe(false);
    expect(inRange({ min_temp: 63, max_temp: null }, 70)).toBe(true);
  });
});
