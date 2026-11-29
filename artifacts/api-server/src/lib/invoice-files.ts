/**
 * Supplier invoice files: format detection, a dependency-free .xlsx reader,
 * text decoding (UTF-8 / Windows-1251, as M.E.Doc exports), XML compaction,
 * and normalisation of AI-recognised receipt lines.
 */
import { inflateRawSync } from "node:zlib";
import iconv from "iconv-lite";
import { normUnit } from "./kitchen.js";

export type InvoiceKind = "pdf" | "image" | "xlsx" | "csv" | "xml" | "unknown";

export function detectInvoiceFile(ext: string, mime: string | undefined, buf: Buffer): InvoiceKind {
  const head = buf.subarray(0, 8);
  if (head.subarray(0, 4).toString("latin1") === "%PDF") return "pdf";
  if (head[0] === 0xff && head[1] === 0xd8) return "image"; // JPEG
  if (head.subarray(1, 4).toString("latin1") === "PNG") return "image";
  if (head.subarray(0, 4).toString("latin1") === "RIFF") return "image"; // WEBP
  if (head[0] === 0x50 && head[1] === 0x4b && (ext === "xlsx" || /spreadsheetml/.test(mime || ""))) return "xlsx";
  const start = buf.subarray(0, 200).toString("latin1").replace(/^﻿|^\xEF\xBB\xBF/, "").trimStart();
  if (start.startsWith("<?xml") || start.startsWith("<") || ext === "xml") return "xml";
  if (["csv", "txt", "tsv"].includes(ext) || /text\/(csv|plain)/.test(mime || "")) return "csv";
  if (/^image\//.test(mime || "")) return "image";
  return "unknown";
}

/** UTF-8 unless it is not valid UTF-8 or the XML prolog says windows-1251. */
export function decodeText(buf: Buffer): string {
  const prolog = buf.subarray(0, 120).toString("latin1");
  if (/encoding=["']?(windows-1251|cp1251)/i.test(prolog)) return iconv.decode(buf, "win1251");
  const utf = buf.toString("utf8");
  if (utf.includes("�")) return iconv.decode(buf, "win1251");
  return utf.replace(/^﻿/, "");
}

/** Drops whitespace and signature blocks to keep the AI prompt small. */
export function compactXml(xml: string): string {
  return xml
    .replace(/<(ds:)?Signature[\s\S]*?<\/(ds:)?Signature>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s+</g, "><")
    .trim();
}

// ─── Minimal .xlsx reader (ZIP + sheet XML) ─────────────────────────────────

function unzip(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  // End of central directory record.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Файл Excel пошкоджений (не ZIP)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml|workbook\.xml)$/.test(name)) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26), lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) files.set(name, Buffer.from(data));
    else if (method === 8) files.set(name, inflateRawSync(data, { maxOutputLength: 50 * 1024 * 1024 }));
  }
  return files;
}

const xmlUnescape = (s: string) => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");

function colIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "");
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Rows of the first worksheet as strings. */
export function readXlsxRows(buf: Buffer, maxRows = 2000): string[][] {
  const files = unzip(buf);
  const shared: string[] = [];
  const ss = files.get("xl/sharedStrings.xml")?.toString("utf8");
  if (ss) {
    for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) || []) {
      shared.push(xmlUnescape((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, "")).join("")));
    }
  }
  const sheetName = [...files.keys()].filter(k => k.startsWith("xl/worksheets/")).sort()[0];
  const sheet = sheetName ? files.get(sheetName)!.toString("utf8") : "";
  const rows: string[][] = [];
  for (const rowXml of sheet.match(/<row[^>]*>[\s\S]*?<\/row>/g) || []) {
    const row: string[] = [];
    for (const c of rowXml.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
      const ref = c.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = c.match(/\bt="(\w+)"/)?.[1];
      let value = "";
      if (type === "inlineStr") value = xmlUnescape((c.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] ?? ""));
      else {
        const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
        value = type === "s" ? (shared[Number(v)] ?? "") : xmlUnescape(v);
      }
      const idx = ref ? colIndex(ref) : row.length;
      while (row.length < idx) row.push("");
      row[idx] = value.trim();
    }
    if (row.some(v => v !== "")) rows.push(row);
    if (rows.length >= maxRows) break;
  }
  return rows;
}

// ─── AI line normalisation ──────────────────────────────────────────────────

const r4 = (v: number) => Math.round(v * 10000) / 10000;

/**
 * Normalises one AI line to «quantity and price in invoice units + conversion
 * factor». Repairs the classic mistake «quantity converted to litres, price
 * left per pack» by checking against the line total.
 */
export function normalizeAiReceiptLine(item: any) {
  let q = Number(item.quantity) || 0;
  let conv = Number(item.conversion_factor) > 0 ? Number(item.conversion_factor) : 1;
  let price = Number(item.price_per_unit) || 0;
  const total = Number(item.total_price) || 0;
  const close = (a: number, b: number) => b > 0 && Math.abs(a - b) / b <= 0.03;
  if (total > 0 && q > 0 && price > 0 && !close(q * price, total)) {
    if (conv > 1 && close((q / conv) * price, total)) {
      q = r4(q / conv); // quantity was already in base units
    } else {
      const packs = Math.round(total / price);
      if (conv === 1 && packs >= 1 && close(packs * price, total) && Math.abs(q / packs - 1) > 0.001) {
        conv = r4(q / packs); q = packs; // base quantity + pack price → packs × factor
      } else {
        price = r4(total / q); // otherwise trust the line total
      }
    }
  }
  item.quantity = q;
  item.conversion_factor = conv;
  item.price_per_unit = price;
  item.unit = normUnit(item.unit) || "кг";
  item.receipt_unit = item.receipt_unit ? normUnit(item.receipt_unit) : (conv > 1 ? "упак" : item.unit);
  for (const f of ["production_date", "expiry_date"]) {
    if (item[f] && !/^\d{4}-\d{2}-\d{2}$/.test(String(item[f]))) item[f] = null;
  }
  return item;
}
