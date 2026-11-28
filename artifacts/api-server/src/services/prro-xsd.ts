import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateXML } from "xmllint-wasm";
import type { PrroDocumentKind } from "./prro-xml.js";

/**
 * Validation against the official DPS schemas check01.xsd / zrep01.xsd
 * (https://tax.gov.ua/baneryi/programni-rro/opis-ari-fiskalnogo-servera/).
 *
 * xmllint-wasm has no windows-1251 decoder, so validation runs on the same
 * document text with the declaration switched to UTF-8. The text is identical
 * to the bytes that are signed (encodePrroXml checks the round trip), so this
 * validates the real content. The fiscal server can also return its current
 * schemas via the "Schemas" command; override paths with PRRO_DPS_*_XSD.
 */

const moduleDir = dirname(fileURLToPath(import.meta.url));
const schemaDirs = [join(moduleDir, "schemas"), join(moduleDir, "../schemas")];
const cache = new Map<string, string>();

function bundled(file: string): string {
  const found = schemaDirs.map(dir => join(dir, file)).find(existsSync);
  if (!found) throw new Error(`DPS XSD ${file} is missing from the build`);
  return found;
}

const asUtf8 = (text: string) => text.replace(/^﻿/, "")
  .replace(/^<\?xml([^>]*?)encoding="[^"]*"/i, "<?xml$1encoding=\"UTF-8\"");

async function schema(path: string): Promise<string> {
  const cached = cache.get(path);
  if (cached) return cached;
  const value = asUtf8(await readFile(path, "utf8"));
  cache.set(path, value);
  return value;
}

export function schemaPath(kind: PrroDocumentKind | "ticket"): string {
  if (kind === "z_report") return process.env.PRRO_DPS_ZREPORT_XSD || bundled("zrep01.xsd");
  if (kind === "ticket") return process.env.PRRO_DPS_TICKET_XSD || bundled("ticket01.xsd");
  return process.env.PRRO_DPS_CHECK_XSD || bundled("check01.xsd");
}

export async function validateAgainstOfficialDpsXsd(xml: string, kind: PrroDocumentKind | "ticket"): Promise<void> {
  const path = schemaPath(kind);
  const result = await validateXML({
    xml: [{ fileName: "document.xml", contents: asUtf8(xml) }],
    schema: [{ fileName: path.split("/").pop() || "schema.xsd", contents: await schema(path) }],
  });
  if (!result.valid) {
    throw new Error(`DPS XSD validation failed: ${result.errors.map(error => error.message).join("; ")}`);
  }
}
