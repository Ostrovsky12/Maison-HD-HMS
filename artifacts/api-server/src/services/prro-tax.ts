import type { PrroTaxInput } from "./prro-xml.js";

/**
 * VAT for software PRRO receipts (CHECKTAX / LETTERS, Z-report TAXES).
 *
 * Prices in the hotel are VAT-inclusive, so the tax is extracted:
 *   VAT = turnover × rate / (100 + rate), rounded to kopecks per letter.
 * Sellers that are not VAT payers (most ФОП on the single tax) get no CHECKTAX
 * block and no letters. Letters are bound to rates per PRRO register; the
 * defaults below can be overridden in prro_registers.tax_letters.
 *
 * Rate selection per line: explicit vatRate / numeric taxCode on the line,
 * then accommodation lines (7% by default, configurable per register as the
 * accountant confirms), then 20%.
 */

export type VatCode = "20" | "14" | "7" | "0" | "exempt";

export const VAT_PERCENT: Record<VatCode, number> = { "20": 20, "14": 14, "7": 7, "0": 0, exempt: 0 };
export const VAT_NAME: Record<VatCode, string> = {
  "20": "ПДВ", "14": "ПДВ", "7": "ПДВ", "0": "ПДВ", exempt: "Без ПДВ",
};
export const DEFAULT_TAX_LETTERS: Record<VatCode, string> = {
  "20": "А", "7": "Б", "14": "В", "0": "Г", exempt: "Д",
};

export interface TaxProfile {
  vatPayer: boolean;
  letters?: Partial<Record<VatCode, string>>;
  /** VAT code for accommodation lines; default "7". */
  accommodationVat?: VatCode;
}

export interface TaxableLine {
  cost: number;
  vatRate?: string | number | null;
  taxCode?: string | null;
  category?: string | null;
}

const isVatCode = (value: string): value is VatCode => ["20", "14", "7", "0", "exempt"].includes(value);
const cents = (value: number) => Math.round(value * 100);

export function letterFor(profile: TaxProfile, code: VatCode): string {
  const letter = profile.letters?.[code] ?? DEFAULT_TAX_LETTERS[code];
  if (!letter || [...letter].length !== 1) throw new Error(`Некоректна податкова літера для ставки ${code}`);
  return letter;
}

export function resolveVatCode(line: TaxableLine, profile: TaxProfile): VatCode {
  const raw = line.vatRate ?? line.taxCode;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const value = String(raw).trim().replace(/%$/, "").toLowerCase();
    if (isVatCode(value)) return value;
    if (["none", "без пдв", "звільнено", "free"].includes(value)) return "exempt";
    // A tax letter configured on the register (e.g. "А") maps back to its rate.
    const letters = { ...DEFAULT_TAX_LETTERS, ...(profile.letters ?? {}) };
    const byLetter = (Object.keys(letters) as VatCode[]).find(code => letters[code].toLowerCase() === value);
    if (byLetter) return byLetter;
    throw new Error(`Невідома ставка ПДВ «${raw}»`);
  }
  if (line.category === "accommodation") return profile.accommodationVat ?? "7";
  return "20";
}

/** Letters for CHECKBODY/LETTERS; empty for non-VAT payers. */
export function lineLetters(line: TaxableLine, profile: TaxProfile): string | undefined {
  if (!profile.vatPayer) return undefined;
  return letterFor(profile, resolveVatCode(line, profile));
}

/** CHECKTAX rows for a receipt (one per letter). */
export function computeTaxes(lines: TaxableLine[], profile: TaxProfile): PrroTaxInput[] {
  if (!profile.vatPayer) return [];
  const turnover = new Map<VatCode, number>();
  for (const line of lines) {
    const code = resolveVatCode(line, profile);
    turnover.set(code, (turnover.get(code) ?? 0) + cents(line.cost));
  }
  return [...turnover.entries()]
    .sort(([a], [b]) => letterFor(profile, a).localeCompare(letterFor(profile, b), "uk"))
    .map(([code, turnoverCents]) => {
      const percent = VAT_PERCENT[code];
      return {
        type: 0,
        name: VAT_NAME[code],
        letter: letterFor(profile, code),
        percent,
        turnover: turnoverCents / 100,
        sourceSum: turnoverCents / 100,
        sum: Math.round(turnoverCents * percent / (100 + percent)) / 100,
      };
    });
}

/** Sum tax rows of several documents (Z-report TAXES). */
export function sumTaxes(rows: PrroTaxInput[][]): PrroTaxInput[] {
  const byLetter = new Map<string, PrroTaxInput & { turnoverC: number; sumC: number; sourceC: number }>();
  for (const row of rows.flat()) {
    const key = `${row.type}:${row.letter}:${row.percent}`;
    const current = byLetter.get(key) ?? { ...row, turnoverC: 0, sumC: 0, sourceC: 0 };
    current.turnoverC += cents(row.turnover);
    current.sumC += cents(row.sum);
    current.sourceC += cents(row.sourceSum ?? row.turnover);
    byLetter.set(key, current);
  }
  return [...byLetter.values()]
    .sort((a, b) => a.letter.localeCompare(b.letter, "uk"))
    .map(({ turnoverC, sumC, sourceC, ...row }) => ({
      ...row, turnover: turnoverC / 100, sourceSum: sourceC / 100, sum: sumC / 100,
    }));
}
