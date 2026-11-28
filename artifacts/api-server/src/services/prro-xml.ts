import iconv from "iconv-lite";

/**
 * XML documents of the software PRRO in the formats of the DPS fiscal server
 * (protocol "ЄВПЕЗ", schemas check01.xsd / zrep01.xsd, document version 1).
 *
 * All documents are produced as JS strings with an `encoding="windows-1251"`
 * declaration and are converted to windows-1251 bytes only by encodePrroXml(),
 * immediately before signing. Field order follows the xs:sequence of the
 * official schemas; the schemas themselves are enforced by prro-xsd.ts.
 */

export type PrroDocumentKind =
  | "open_shift" | "close_shift" | "offline_begin" | "offline_end"
  | "sale" | "refund" | "service_deposit" | "service_issue" | "storno"
  | "z_report";

export type PrroCheckKind = Exclude<PrroDocumentKind, "z_report">;

/** CheckDocumentType (DOCTYPE) from the DPS fiscal-server API. */
export const CHECK_DOCTYPE: Record<PrroCheckKind, number> = {
  sale: 0, refund: 0, service_deposit: 0, service_issue: 0, storno: 0,
  open_shift: 100, close_shift: 101, offline_begin: 102, offline_end: 103,
};

/** CheckDocumentSubType (DOCSUBTYPE); only meaningful for DOCTYPE 0. */
export const CHECK_DOCSUBTYPE: Partial<Record<PrroCheckKind, number>> = {
  sale: 0, refund: 1, service_deposit: 2, service_issue: 4, storno: 5,
};

/** Documents that move money or goods ("фінансово значущі"). */
export const FINANCIAL_KINDS: readonly PrroDocumentKind[] = [
  "sale", "refund", "service_deposit", "service_issue", "storno", "z_report",
];

export const isServiceKind = (kind: PrroDocumentKind) =>
  ["open_shift", "close_shift", "offline_begin", "offline_end"].includes(kind);

export interface PrroHeaderInput {
  /** GUID of the document; constant across retries of the same document. */
  uid: string;
  /** TIN: ЄДРПОУ / ДРФО / passport of the seller. */
  sellerTaxId: string;
  /** IPN: individual VAT number (12 digits), only for VAT payers. */
  sellerVatNumber?: string | null;
  sellerName: string;
  pointName: string;
  pointAddress?: string | null;
  occurredAt: Date;
  /** ORDERNUM: continuous local number of the PRRO. */
  localNumber: number;
  /** CASHDESKNUM: local number of the PRRO from form 1-ПРРО. */
  cashDeskNumber: string;
  /** CASHREGISTERNUM: fiscal number of the PRRO assigned by DPS. */
  fiscalNumber: string;
  cashierName?: string | null;
  testing?: boolean;
  /** Present only for documents created in offline mode. */
  offline?: {
    fiscalNumber: string;
    prevDocHash?: string | null;
    revokeLastOnlineDoc?: boolean;
  } | null;
  /** ORDERRETNUM: fiscal number of the sale being refunded. */
  returnFiscalNumber?: string | null;
  /** ORDERSTORNUM: fiscal number of the check being cancelled. */
  stornoFiscalNumber?: string | null;
  comment?: string | null;
}

export interface PrroLineInput {
  code?: string | null;
  name: string;
  uktzed?: string | null;
  dkpp?: string | null;
  unitCode?: number | null;
  unitName?: string | null;
  quantity: number;
  unitPrice: number;
  cost: number;
  letters?: string | null;
  exciseLabels?: string[];
}

export interface PrroPaymentInput {
  /** PAYFORMCD: 0 cash, 1 bank card, 2 prepayment, 3 credit, ... */
  code: number;
  name: string;
  sum: number;
  provided?: number;
  remains?: number;
}

export interface PrroTaxInput {
  /** 0 VAT, 1 excise, ... */
  type: number;
  name: string;
  letter: string;
  percent: number;
  turnover: number;
  sourceSum?: number;
  sum: number;
  /** SIGN: true if the tax is NOT included in the price. */
  excluded?: boolean;
}

export interface CheckDocumentInput {
  kind: PrroCheckKind;
  header: PrroHeaderInput;
  total?: number;
  lines?: PrroLineInput[];
  payments?: PrroPaymentInput[];
  taxes?: PrroTaxInput[];
}

export interface ZReportSection {
  sum: number;
  count: number;
  payForms: { code: number; name: string; sum: number }[];
  taxes: PrroTaxInput[];
}

export interface ZReportInput {
  header: PrroHeaderInput;
  realiz?: ZReportSection | null;
  ret?: ZReportSection | null;
  serviceInput: number;
  serviceOutput: number;
}

export class PrroXmlError extends Error {}

const XML_DECLARATION = "<?xml version=\"1.0\" encoding=\"windows-1251\"?>";
const NS = "xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"";
const cents = (value: number) => Math.round(value * 100);
export const money = (value: number) => (cents(value) / 100).toFixed(2);
const quantity = (value: number) => (Math.round(value * 1000) / 1000).toFixed(3);
const esc = (value: unknown) => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll("\"", "&quot;").replaceAll("'", "&apos;");
const el = (name: string, value: unknown) => `<${name}>${esc(value)}</${name}>`;
const opt = (name: string, value: unknown) =>
  value === undefined || value === null || value === "" ? "" : el(name, value);
const truncate = (value: string | null | undefined, max: number) =>
  value === undefined || value === null ? value : value.slice(0, max);

function kyivParts(value: Date): Record<string, string> {
  return Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(value).map(part => [part.type, part.value]));
}

/** ORDERDATE in ddMMyyyy, Kyiv time. */
export function prroDate(value: Date): string {
  const p = kyivParts(value);
  return `${p.day}${p.month}${p.year}`;
}

/** ORDERTIME in HHmmss, Kyiv time. */
export function prroTime(value: Date): string {
  const p = kyivParts(value);
  return `${p.hour}${p.minute}${p.second}`;
}

const TIN = /^([0-9]{5,10}|[АБВГДЕЄЖЗИІКЛМНОПРСТУФХЦЧШЩЮЯ]{2}[0-9]{6}|[0-9]{9})$/;
const IPN = /^([0-9]{6,12})$/;

function assertHeader(header: PrroHeaderInput, kind: PrroDocumentKind) {
  if (!header.uid || !/^[0-9A-Fa-f-]{36}$/.test(header.uid)) throw new PrroXmlError("PRRO XML: UID must be a GUID");
  if (!TIN.test(header.sellerTaxId ?? "")) throw new PrroXmlError("PRRO XML: TIN (ЄДРПОУ/ДРФО) продавця некоректний");
  if (header.sellerVatNumber && !IPN.test(header.sellerVatNumber)) {
    throw new PrroXmlError("PRRO XML: IPN платника ПДВ некоректний");
  }
  if (!header.sellerName?.trim() || !header.pointName?.trim()) throw new PrroXmlError("PRRO XML: ORGNM/POINTNM обов'язкові");
  if (!Number.isInteger(header.localNumber) || header.localNumber <= 0) {
    throw new PrroXmlError("PRRO XML: ORDERNUM must be a positive local number");
  }
  if (!/^[1-9][0-9]{0,63}$/.test(header.cashDeskNumber ?? "")) {
    throw new PrroXmlError("PRRO XML: CASHDESKNUM must be the numeric local PRRO number from 1-ПРРО");
  }
  if (!/^[1-9][0-9]{0,127}$/.test(header.fiscalNumber ?? "")) {
    throw new PrroXmlError("PRRO XML: CASHREGISTERNUM must be the numeric fiscal PRRO number");
  }
  if (Number.isNaN(header.occurredAt?.getTime())) throw new PrroXmlError("PRRO XML: invalid document time");
  if (kind === "refund" && !header.returnFiscalNumber) {
    throw new PrroXmlError("PRRO XML: refund requires ORDERRETNUM (fiscal number of the sale)");
  }
  if (kind === "storno" && !header.stornoFiscalNumber) {
    throw new PrroXmlError("PRRO XML: storno requires ORDERSTORNUM");
  }
  if ((kind === "offline_begin" || kind === "offline_end") && !header.offline) {
    throw new PrroXmlError("PRRO XML: offline session documents must carry an offline fiscal number");
  }
}

function checkHead(kind: PrroCheckKind, h: PrroHeaderInput): string {
  const subtype = CHECK_DOCSUBTYPE[kind];
  // TESTING is not allowed in offline begin/end documents.
  const testing = h.testing && kind !== "offline_begin" && kind !== "offline_end";
  return "<CHECKHEAD>" +
    el("DOCTYPE", CHECK_DOCTYPE[kind]) +
    (subtype === undefined ? "" : el("DOCSUBTYPE", subtype)) +
    el("UID", h.uid.toUpperCase()) +
    el("TIN", h.sellerTaxId) +
    opt("IPN", h.sellerVatNumber) +
    el("ORGNM", truncate(h.sellerName, 256)) +
    el("POINTNM", truncate(h.pointName, 256)) +
    opt("POINTADDR", truncate(h.pointAddress, 256)) +
    el("ORDERDATE", prroDate(h.occurredAt)) +
    el("ORDERTIME", prroTime(h.occurredAt)) +
    el("ORDERNUM", h.localNumber) +
    el("CASHDESKNUM", h.cashDeskNumber) +
    el("CASHREGISTERNUM", h.fiscalNumber) +
    (kind === "refund" ? el("ORDERRETNUM", h.returnFiscalNumber) : "") +
    (kind === "storno" ? el("ORDERSTORNUM", h.stornoFiscalNumber) : "") +
    (kind === "offline_begin" && h.offline?.revokeLastOnlineDoc ? el("REVOKELASTONLINEDOC", "true") : "") +
    opt("CASHIER", truncate(h.cashierName, 128)) +
    opt("COMMENT", truncate(h.comment, 1024)) +
    el("VER", 1) +
    (h.offline ? el("ORDERTAXNUM", h.offline.fiscalNumber) + el("OFFLINE", "true") : "") +
    (h.offline?.prevDocHash ? el("PREVDOCHASH", h.offline.prevDocHash) : "") +
    (testing ? el("TESTING", "true") : "") +
    "</CHECKHEAD>";
}

function taxRows(taxes: PrroTaxInput[]): string {
  return taxes.map((tax, index) => `<ROW ROWNUM="${index + 1}">` +
    el("TYPE", tax.type) + el("NAME", truncate(tax.name, 64)) + el("LETTER", tax.letter) +
    el("PRC", money(tax.percent)) + el("SIGN", tax.excluded ? "true" : "false") +
    el("TURNOVER", money(tax.turnover)) +
    (tax.sourceSum === undefined ? "" : el("SOURCESUM", money(tax.sourceSum))) +
    el("SUM", money(tax.sum)) + "</ROW>").join("");
}

function assertMoney(value: number | undefined, label: string) {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    throw new PrroXmlError(`PRRO XML: invalid ${label}`);
  }
}

export function buildCheckXml(input: CheckDocumentInput): string {
  const { kind, header } = input;
  assertHeader(header, kind);
  let body = "";
  if (kind === "sale" || kind === "refund") {
    const lines = input.lines ?? [];
    const payments = input.payments ?? [];
    if (!lines.length) throw new PrroXmlError("PRRO XML: fiscal receipt body is required");
    if (!payments.length) throw new PrroXmlError("PRRO XML: at least one payment form is required");
    assertMoney(input.total, "total");
    for (const line of lines) {
      if (!line.name?.trim() || !Number.isFinite(line.quantity) || line.quantity <= 0 ||
          !Number.isFinite(line.unitPrice) || line.unitPrice < 0 || !Number.isFinite(line.cost) || line.cost < 0) {
        throw new PrroXmlError("PRRO XML: invalid monetary or line value");
      }
      if (Math.abs(cents(line.quantity * line.unitPrice) - cents(line.cost)) > 1) {
        throw new PrroXmlError(`PRRO XML: COST of «${line.name}» does not equal AMOUNT × PRICE`);
      }
    }
    const lineCents = lines.reduce((sum, line) => sum + cents(line.cost), 0);
    if (lineCents !== cents(input.total!)) throw new PrroXmlError("PRRO XML: line total does not match document total");
    const payCents = payments.reduce((sum, payment) => sum + cents(payment.sum), 0);
    if (payCents !== cents(input.total!)) throw new PrroXmlError("PRRO XML: payments do not match document total");
    const taxes = input.taxes ?? [];
    body += `<CHECKTOTAL>${el("SUM", money(input.total!))}</CHECKTOTAL>`;
    body += "<CHECKPAY>" + payments.map((payment, index) => `<ROW ROWNUM="${index + 1}">` +
      el("PAYFORMCD", payment.code) + el("PAYFORMNM", truncate(payment.name, 128)) + el("SUM", money(payment.sum)) +
      (payment.provided === undefined ? "" : el("PROVIDED", money(payment.provided))) +
      (payment.remains ? el("REMAINS", money(payment.remains)) : "") + "</ROW>").join("") + "</CHECKPAY>";
    if (taxes.length) body += `<CHECKTAX>${taxRows(taxes)}</CHECKTAX>`;
    body += "<CHECKBODY>" + lines.map((line, index) => `<ROW ROWNUM="${index + 1}">` +
      opt("CODE", truncate(line.code, 64)) +
      opt("UKTZED", line.uktzed) +
      opt("DKPP", line.dkpp) +
      el("NAME", truncate(line.name.trim(), 1024)) +
      (line.unitCode ? el("UNITCD", line.unitCode) : "") +
      opt("UNITNM", truncate(line.unitName, 64)) +
      el("AMOUNT", quantity(line.quantity)) +
      el("PRICE", money(line.unitPrice)) +
      opt("LETTERS", truncate(line.letters, 15)) +
      el("COST", money(line.cost)) +
      (line.exciseLabels?.length
        ? "<EXCISELABELS>" + line.exciseLabels.map((label, i) =>
          `<ROW ROWNUM="${i + 1}">${el("EXCISELABEL", label)}</ROW>`).join("") + "</EXCISELABELS>"
        : "") +
      "</ROW>").join("") + "</CHECKBODY>";
  } else if (kind === "service_deposit" || kind === "service_issue") {
    assertMoney(input.total, "service amount");
    if (cents(input.total!) <= 0) throw new PrroXmlError("PRRO XML: service amount must be positive");
    body += `<CHECKTOTAL>${el("SUM", money(input.total!))}</CHECKTOTAL>`;
  } else if (kind === "storno") {
    // The fiscal server registers storno with a zero cancelled amount.
  }
  return `${XML_DECLARATION}<CHECK ${NS} xsi:noNamespaceSchemaLocation="check01.xsd">${checkHead(kind, header)}${body}</CHECK>`;
}

function zSection(name: string, section: ZReportSection): string {
  return `<${name}>` + el("SUM", money(section.sum)) + el("ORDERSCNT", section.count) +
    (section.payForms.length ? "<PAYFORMS>" + section.payForms.map((form, index) => `<ROW ROWNUM="${index + 1}">` +
      el("PAYFORMCD", form.code) + el("PAYFORMNM", truncate(form.name, 64)) + el("SUM", money(form.sum)) + "</ROW>").join("") + "</PAYFORMS>" : "") +
    (section.taxes.length ? `<TAXES>${taxRows(section.taxes)}</TAXES>` : "") +
    `</${name}>`;
}

export function buildZReportXml(input: ZReportInput): string {
  const h = input.header;
  assertHeader(h, "z_report");
  assertMoney(input.serviceInput, "SERVICEINPUT");
  assertMoney(input.serviceOutput, "SERVICEOUTPUT");
  const head = "<ZREPHEAD>" +
    el("UID", h.uid.toUpperCase()) + el("TIN", h.sellerTaxId) + opt("IPN", h.sellerVatNumber) +
    el("ORGNM", truncate(h.sellerName, 256)) + el("POINTNM", truncate(h.pointName, 256)) +
    opt("POINTADDR", truncate(h.pointAddress, 256)) +
    el("ORDERDATE", prroDate(h.occurredAt)) + el("ORDERTIME", prroTime(h.occurredAt)) +
    el("ORDERNUM", h.localNumber) + el("CASHDESKNUM", h.cashDeskNumber) + el("CASHREGISTERNUM", h.fiscalNumber) +
    opt("CASHIER", truncate(h.cashierName, 128)) + el("VER", 1) +
    (h.offline ? el("ORDERTAXNUM", h.offline.fiscalNumber) + el("OFFLINE", "true") : "") +
    (h.offline?.prevDocHash ? el("PREVDOCHASH", h.offline.prevDocHash) : "") +
    (h.testing ? el("TESTING", "true") : "") +
    "</ZREPHEAD>";
  const body = (input.realiz ? zSection("ZREPREALIZ", input.realiz) : "") +
    (input.ret ? zSection("ZREPRETURN", input.ret) : "") +
    `<ZREPBODY>${el("SERVICEINPUT", money(input.serviceInput))}${el("SERVICEOUTPUT", money(input.serviceOutput))}</ZREPBODY>`;
  return `${XML_DECLARATION}<ZREP ${NS} xsi:noNamespaceSchemaLocation="zrep01.xsd">${head}${body}</ZREP>`;
}

/**
 * Replace characters that windows-1251 cannot represent. iconv-lite would turn
 * them into "?" silently; doing it explicitly keeps the stored XML identical
 * to the signed bytes.
 */
export function toWindows1251Safe(value: string): string {
  let out = "";
  for (const char of value) {
    const roundTrip = iconv.decode(iconv.encode(char, "windows-1251"), "windows-1251");
    out += roundTrip === char ? char : (/\s/.test(char) ? " " : "?");
  }
  return out;
}

/** Bytes that are signed and sent to the fiscal server. */
export function encodePrroXml(xml: string): Buffer {
  if (!xml.startsWith(XML_DECLARATION)) throw new PrroXmlError("PRRO XML: windows-1251 declaration is required");
  const bytes = iconv.encode(xml, "windows-1251");
  if (iconv.decode(bytes, "windows-1251") !== xml) {
    throw new PrroXmlError("PRRO XML: document contains characters outside windows-1251");
  }
  return bytes;
}

export function decodePrroXml(bytes: Buffer): string {
  const head = bytes.subarray(0, 100).toString("latin1");
  return /encoding="utf-8"/i.test(head) ? bytes.toString("utf8").replace(/^﻿/, "") : iconv.decode(bytes, "windows-1251");
}

export function xmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return match?.[1]
    ?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

/** Quick structural gate; the full contract is the official XSD (prro-xsd.ts). */
export function validatePrroXml(xml: string, kind: PrroDocumentKind): void {
  const root = kind === "z_report" ? "ZREP" : "CHECK";
  if (!xml.startsWith(XML_DECLARATION) || !xml.includes(`<${root} `) || !xml.endsWith(`</${root}>`)) {
    throw new PrroXmlError(`PRRO XML: invalid ${root} root`);
  }
  const required = kind === "z_report"
    ? ["UID", "TIN", "ORGNM", "ORDERDATE", "ORDERTIME", "ORDERNUM", "CASHDESKNUM", "CASHREGISTERNUM", "VER"]
    : ["DOCTYPE", "UID", "TIN", "ORGNM", "ORDERDATE", "ORDERTIME", "ORDERNUM", "CASHDESKNUM", "CASHREGISTERNUM", "VER"];
  for (const tag of required) {
    if (!new RegExp(`<${tag}>[^<]+</${tag}>`).test(xml)) throw new PrroXmlError(`PRRO XML: ${tag} is required`);
  }
  if (kind !== "z_report" && xmlTag(xml, "DOCTYPE") !== String(CHECK_DOCTYPE[kind])) {
    throw new PrroXmlError(`PRRO XML: DOCTYPE does not match ${kind}`);
  }
  if ((kind === "sale" || kind === "refund") && !xml.includes("<CHECKBODY>")) {
    throw new PrroXmlError("PRRO XML: fiscal receipt body is required");
  }
}
