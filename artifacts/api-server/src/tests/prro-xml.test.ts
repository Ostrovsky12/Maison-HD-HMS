import { describe, expect, it } from "vitest";
import iconv from "iconv-lite";
import {
  buildCheckXml, buildZReportXml, encodePrroXml, prroDate, prroTime, toWindows1251Safe, validatePrroXml,
  type PrroHeaderInput,
} from "../services/prro-xml.js";
import { validateAgainstOfficialDpsXsd } from "../services/prro-xsd.js";
import { computeTaxes, lineLetters } from "../services/prro-tax.js";

const header: PrroHeaderInput = {
  uid: "f32ee0ef-f8ee-46bd-9943-881af3f982f5",
  sellerTaxId: "12345678",
  sellerVatNumber: "123456789012",
  sellerName: "ТОВ «Мезон»",
  pointName: "Ресторан \"Тераса\"",
  pointAddress: "Київ, вул. Сонячна, 1",
  occurredAt: new Date("2026-09-12T09:10:11Z"),
  localNumber: 7,
  cashDeskNumber: "1",
  fiscalNumber: "4000123456",
  cashierName: "Іваненко І.І.",
};

const sale = () => buildCheckXml({
  kind: "sale",
  header,
  total: 155,
  lines: [
    { name: "Кава & круасан", quantity: 2, unitPrice: 50, cost: 100, letters: "А", unitName: "шт", unitCode: 2009 },
    { name: "Проживання", quantity: 1, unitPrice: 55, cost: 55, letters: "Б", unitName: "доба" },
  ],
  payments: [{ code: 0, name: "ГОТІВКА", sum: 100, provided: 100 }, { code: 1, name: "КАРТКА", sum: 55, provided: 55 }],
  taxes: computeTaxes([{ cost: 100, vatRate: "20" }, { cost: 55, category: "accommodation" }], { vatPayer: true }),
});

describe("PRRO XML in the DPS check01/zrep01 formats", () => {
  it("builds a sale receipt that passes the official check01.xsd", async () => {
    const xml = sale();
    expect(xml.startsWith('<?xml version="1.0" encoding="windows-1251"?><CHECK ')).toBe(true);
    expect(xml).toContain("<DOCTYPE>0</DOCTYPE><DOCSUBTYPE>0</DOCSUBTYPE>");
    expect(xml).toContain("<UID>F32EE0EF-F8EE-46BD-9943-881AF3F982F5</UID>");
    expect(xml).toContain("<ORDERDATE>12092026</ORDERDATE>");
    expect(xml).toContain("<ORDERTIME>121011</ORDERTIME>");
    expect(xml).toContain("<NAME>Кава &amp; круасан</NAME>");
    expect(xml).toContain("<AMOUNT>2.000</AMOUNT><PRICE>50.00</PRICE><LETTERS>А</LETTERS><COST>100.00</COST>");
    expect(xml).not.toContain("<ORDERTAXNUM>");
    await expect(validateAgainstOfficialDpsXsd(xml, "sale")).resolves.toBeUndefined();
    expect(() => validatePrroXml(xml, "sale")).not.toThrow();
  });

  it("encodes the signed bytes in windows-1251", () => {
    const bytes = encodePrroXml(sale());
    expect(bytes.includes(Buffer.from("Кава", "utf8"))).toBe(false);
    expect(bytes.includes(iconv.encode("Кава", "windows-1251"))).toBe(true);
    expect(iconv.decode(bytes, "windows-1251")).toBe(sale());
  });

  it("extracts VAT per letter: 20% and 7% (accommodation)", () => {
    const taxes = computeTaxes([{ cost: 100, vatRate: "20" }, { cost: 55, category: "accommodation" }], { vatPayer: true });
    expect(taxes).toEqual([
      expect.objectContaining({ letter: "А", percent: 20, turnover: 100, sum: 16.67 }),
      expect.objectContaining({ letter: "Б", percent: 7, turnover: 55, sum: 3.6 }),
    ]);
    expect(computeTaxes([{ cost: 100 }], { vatPayer: false })).toEqual([]);
    expect(lineLetters({ cost: 1, vatRate: "20" }, { vatPayer: false })).toBeUndefined();
    expect(lineLetters({ cost: 1, taxCode: "20" }, { vatPayer: true, letters: { "20": "Е" } })).toBe("Е");
  });

  it("builds refund, storno, service deposit/issue and shift documents accepted by the XSD", async () => {
    const docs: [Parameters<typeof buildCheckXml>[0], string][] = [
      [{ kind: "refund", header: { ...header, returnFiscalNumber: "1317959" }, total: 50,
        lines: [{ name: "Кава", quantity: 1, unitPrice: 50, cost: 50 }], payments: [{ code: 0, name: "ГОТІВКА", sum: 50 }] },
      "<DOCSUBTYPE>1</DOCSUBTYPE>"],
      [{ kind: "storno", header: { ...header, stornoFiscalNumber: "1317959" } }, "<ORDERSTORNUM>1317959</ORDERSTORNUM>"],
      [{ kind: "service_deposit", header, total: 500 }, "<DOCSUBTYPE>2</DOCSUBTYPE>"],
      [{ kind: "service_issue", header, total: 120.5 }, "<DOCSUBTYPE>4</DOCSUBTYPE>"],
      [{ kind: "open_shift", header }, "<DOCTYPE>100</DOCTYPE>"],
      [{ kind: "close_shift", header }, "<DOCTYPE>101</DOCTYPE>"],
    ];
    for (const [input, marker] of docs) {
      const xml = buildCheckXml(input);
      expect(xml).toContain(marker);
      await expect(validateAgainstOfficialDpsXsd(xml, input.kind)).resolves.toBeUndefined();
    }
  });

  it("builds offline documents with ORDERTAXNUM, OFFLINE and PREVDOCHASH", async () => {
    const begin = buildCheckXml({ kind: "offline_begin", header: { ...header, testing: true, offline: { fiscalNumber: "82563.1.6127", revokeLastOnlineDoc: true } } });
    expect(begin).toContain("<DOCTYPE>102</DOCTYPE>");
    expect(begin).toContain("<REVOKELASTONLINEDOC>true</REVOKELASTONLINEDOC>");
    expect(begin).not.toContain("<TESTING>");
    const check = buildCheckXml({
      kind: "service_deposit", total: 10,
      header: { ...header, offline: { fiscalNumber: "82563.2.17", prevDocHash: "a".repeat(64) } },
    });
    expect(check).toContain("<ORDERTAXNUM>82563.2.17</ORDERTAXNUM><OFFLINE>true</OFFLINE><PREVDOCHASH>");
    await expect(validateAgainstOfficialDpsXsd(begin, "offline_begin")).resolves.toBeUndefined();
    await expect(validateAgainstOfficialDpsXsd(check, "service_deposit")).resolves.toBeUndefined();
  });

  it("builds a full Z-report that passes the official zrep01.xsd", async () => {
    const xml = buildZReportXml({
      header: { ...header, testing: true },
      realiz: {
        sum: 155, count: 2,
        payForms: [{ code: 0, name: "ГОТІВКА", sum: 100 }, { code: 1, name: "КАРТКА", sum: 55 }],
        taxes: computeTaxes([{ cost: 100 }, { cost: 55, category: "accommodation" }], { vatPayer: true }),
      },
      ret: { sum: 50, count: 1, payForms: [{ code: 0, name: "ГОТІВКА", sum: 50 }], taxes: [] },
      serviceInput: 500, serviceOutput: 120.5,
    });
    expect(xml).toContain("<ZREPREALIZ><SUM>155.00</SUM><ORDERSCNT>2</ORDERSCNT><PAYFORMS>");
    expect(xml).toContain("<ZREPRETURN><SUM>50.00</SUM><ORDERSCNT>1</ORDERSCNT>");
    expect(xml).toContain("<ZREPBODY><SERVICEINPUT>500.00</SERVICEINPUT><SERVICEOUTPUT>120.50</SERVICEOUTPUT></ZREPBODY>");
    expect(xml).toContain("<TESTING>true</TESTING>");
    await expect(validateAgainstOfficialDpsXsd(xml, "z_report")).resolves.toBeUndefined();
  });

  it("rejects inconsistent documents before signing", () => {
    expect(() => buildCheckXml({ kind: "sale", header, total: 99, lines: [{ name: "A", quantity: 2, unitPrice: 50, cost: 100 }], payments: [{ code: 0, name: "Г", sum: 99 }] }))
      .toThrow("line total");
    expect(() => buildCheckXml({ kind: "sale", header, total: 100, lines: [{ name: "A", quantity: 2, unitPrice: 50, cost: 100 }], payments: [{ code: 0, name: "Г", sum: 90 }] }))
      .toThrow("payments");
    expect(() => buildCheckXml({ kind: "sale", header, total: 100, lines: [{ name: "A", quantity: 1, unitPrice: 50, cost: 100 }], payments: [{ code: 0, name: "Г", sum: 100 }] }))
      .toThrow("AMOUNT × PRICE");
    expect(() => buildCheckXml({ kind: "refund", header, total: 1, lines: [{ name: "A", quantity: 1, unitPrice: 1, cost: 1 }], payments: [{ code: 0, name: "Г", sum: 1 }] }))
      .toThrow("ORDERRETNUM");
    expect(() => buildCheckXml({ kind: "open_shift", header: { ...header, localNumber: 0 } })).toThrow("ORDERNUM");
    expect(() => buildCheckXml({ kind: "open_shift", header: { ...header, cashDeskNumber: "kitchen" } })).toThrow("CASHDESKNUM");
    expect(() => validatePrroXml("<CHECK></CHECK>", "sale")).toThrow("PRRO XML");
  });

  it("the XSD gate rejects structurally wrong documents", async () => {
    const broken = sale().replace("<DOCTYPE>0</DOCTYPE>", "");
    await expect(validateAgainstOfficialDpsXsd(broken, "sale")).rejects.toThrow("DPS XSD validation failed");
  });

  it("formats Kyiv date/time and keeps text inside windows-1251", () => {
    expect(prroDate(new Date("2026-12-31T22:30:00Z"))).toBe("01012027");
    expect(prroTime(new Date("2026-12-31T22:30:05Z"))).toBe("003005");
    expect(toWindows1251Safe("Кава ☕ «латте»")).toBe("Кава ? «латте»");
  });
});
