import { describe, expect, it } from "vitest";
import { fetchPrivatStatement, privatDate, syncStartDate } from "../lib/privatbank-autoclient.js";
import { parseBankDate, parseBankEvent } from "../lib/bank-feed.js";
import { buildNbuQrPayload, buildNbuQrUrl, invoicePaymentPurpose, validateNbuQrInput } from "../lib/nbu-qr.js";

describe("NBU QR format 002", () => {
  const input = { recipientName: "ФОП Приклад", iban: "UA213052990000026006000000001", taxId: "1234567890", amount: 3000, purpose: invoicePaymentPurpose("Р-2026-0042") };

  it("builds the LF-separated payload used by maisonhd-paynow", () => {
    const payload = buildNbuQrPayload(input);
    expect(payload.split("\n")).toEqual([
      "BCD", "002", "1", "UCT", "", "ФОП Приклад", "UA213052990000026006000000001", "UAH3000.00", "1234567890", "", "", "Оплата за рахунком № Р-2026-0042", "",
    ]);
  });

  it("encodes the payload as Base64URL after the NBU launcher", () => {
    const url = buildNbuQrUrl(buildNbuQrPayload(input));
    expect(url.startsWith("https://qr.bank.gov.ua/")).toBe(true);
    const decoded = Buffer.from(url.slice("https://qr.bank.gov.ua/".length), "base64url").toString("utf8");
    expect(decoded).toBe(buildNbuQrPayload(input));
    expect(url.slice("https://qr.bank.gov.ua/".length)).not.toMatch(/[+/=]/);
  });

  it("refuses incomplete requisites", () => {
    expect(validateNbuQrInput(input)).toBeNull();
    expect(validateNbuQrInput({ ...input, iban: "UA12" })).toBe("iban_invalid");
    expect(validateNbuQrInput({ ...input, taxId: "" })).toBe("tax_id_invalid");
    expect(validateNbuQrInput({ ...input, amount: 0 })).toBe("amount_invalid");
  });
});

describe("PrivatBank rows", () => {
  it("uses REF+REFN as id, SUM_E as amount and the Kyiv timestamp", () => {
    const e = parseBankEvent({ REF: "ABC", REFN: "1", SUM: "100", SUM_E: "1 500,00", CCY: "UAH", TRANTYPE: "C", PR_PR: "r", OSND: "Оплата за рахунком № Р-2026-0042", DATE_TIME_DAT_OD_TIM_P: "28.11.2026 14:05:00" });
    expect(e).toMatchObject({ externalId: "ABC1", amount: 1500, direction: "credit" });
    expect((e as any).bookedAt.toISOString()).toBe("2026-11-28T12:05:00.000Z");
  });

  it("skips operations that are not settled yet", () => {
    expect(parseBankEvent({ REF: "A", REFN: "1", SUM: "10", TRANTYPE: "C", PR_PR: "p" })).toEqual({ error: "not_settled" });
  });

  it("parses dates", () => {
    expect(parseBankDate("28.11.2026")?.toISOString()).toBe("2026-11-27T22:00:00.000Z");
    expect(parseBankDate("2026-11-28T10:00:00Z")?.toISOString()).toBe("2026-11-28T10:00:00.000Z");
    expect(parseBankDate("nonsense")).toBeNull();
  });
});

describe("PrivatBank statement fetch", () => {
  it("formats dates as DD-MM-YYYY in Kyiv time", () => {
    expect(privatDate(new Date("2026-11-27T22:30:00Z"))).toBe("28-11-2026");
  });

  it("starts one day before the last sync, at most 31 days back", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    expect(syncStartDate(null, now).toISOString()).toBe("2026-10-28T12:00:00.000Z");
    expect(syncStartDate(new Date("2026-11-28T11:00:00Z"), now).toISOString()).toBe("2026-11-27T11:00:00.000Z");
    expect(syncStartDate(new Date("2025-01-01T00:00:00Z"), now).toISOString()).toBe("2026-10-28T12:00:00.000Z");
  });

  it("follows next_page_id and sends the token header", async () => {
    const calls: any[] = [];
    const pages = [
      { status: "SUCCESS", exist_next_page: true, next_page_id: "p2", transactions: [{ REF: "1", REFN: "1" }] },
      { status: "SUCCESS", exist_next_page: false, transactions: [{ REF: "2", REFN: "1" }] },
    ];
    const fetchImpl = async (url: string, init: any) => {
      calls.push({ url, token: init.headers.token });
      return { ok: true, status: 200, text: async () => JSON.stringify(pages[calls.length - 1]) };
    };
    const result = await fetchPrivatStatement({ token: "tkn", iban: "UA213052990000026006000000001", start: new Date("2026-11-01T10:00:00Z"), end: new Date("2026-11-28T10:00:00Z") }, fetchImpl);
    expect(result).toMatchObject({ pages: 2 });
    expect(result.rows).toHaveLength(2);
    expect(calls[0].url).toContain("acc=UA213052990000026006000000001");
    expect(calls[0].url).toContain("startDate=01-11-2026");
    expect(calls[1].url).toContain("followId=p2");
    expect(calls.every((c) => c.token === "tkn")).toBe(true);
  });

  it("reports bank errors without the response body", async () => {
    const fetchImpl = async () => ({ ok: false, status: 401, text: async () => '{"token":"secret-echo"}' });
    await expect(fetchPrivatStatement({ token: "t", iban: "UA213052990000026006000000001", start: new Date(), end: new Date() }, fetchImpl))
      .rejects.toThrow("ПриватБанк: токен не прийнято (401)");
  });
});
