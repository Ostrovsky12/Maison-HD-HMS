/**
 * VAT rules for hotel documents (invoices, acts).
 *
 * - A seller that is not a VAT payer (most FOP) issues documents "без ПДВ":
 *   every line is VAT-exempt, not "0%".
 * - Accommodation is taxed at 7%; SPA, pool and other non-accommodation units,
 *   add-ons and ordered services at 20%.
 * - Tourist tax is never a VAT object.
 */

export type VatEntity = {
  isVatPayer?: boolean | null;
  is_vat_payer?: boolean | null;
  type?: string | null;
} | null | undefined;

/** Explicit flag wins. Unknown flag: legal entities (ТОВ/ПП) are payers, FOP are not. */
export function sellerIsVatPayer(entity: VatEntity): boolean {
  if (!entity) return false;
  const flag = entity.isVatPayer ?? entity.is_vat_payer;
  if (flag === true) return true;
  if (flag === false) return false;
  return entity.type !== "fop";
}

/** Property/unit types that are services, not accommodation (no 7% rate). */
export const NON_ACCOMMODATION_TYPES = ["spa", "pool", "sauna", "bath", "conference", "restaurant"] as const;

export function isAccommodationType(type: string | null | undefined): boolean {
  if (!type) return true;
  return !(NON_ACCOMMODATION_TYPES as readonly string[]).includes(String(type).toLowerCase());
}

export type HotelLineKind = "accommodation" | "service" | "tourist_tax";

export type LineVat = { vatRate: 0 | 7 | 20; vatExempt: boolean };

export function vatForLine(kind: HotelLineKind, opts: { sellerIsVatPayer: boolean; isAccommodation?: boolean }): LineVat {
  if (kind === "tourist_tax" || !opts.sellerIsVatPayer) return { vatRate: 0, vatExempt: true };
  if (kind === "accommodation" && opts.isAccommodation !== false) return { vatRate: 7, vatExempt: false };
  return { vatRate: 20, vatExempt: false };
}

/**
 * Rate code for accounting document_items.vat_rate ("20" | "7" | "0" | "exempt").
 * "exempt" means "не є об'єктом ПДВ / без ПДВ", "0" is a real 0% rate.
 */
export function actVatRateCode(item: { vatRate?: unknown; vat_rate?: unknown; vatExempt?: unknown }, fallback: "20" | "7" | "exempt"): "20" | "7" | "0" | "exempt" {
  if (item.vatExempt === true) return "exempt";
  const raw = item.vat_rate ?? item.vatRate;
  if (raw === undefined || raw === null || raw === "") return fallback;
  const code = String(raw);
  if (code === "20" || code === "7" || code === "exempt") return code;
  // Legacy hotel invoices stored "без ПДВ" lines as vatRate 0.
  if (code === "0") return "exempt";
  return fallback;
}
