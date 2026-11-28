import { describe, expect, it } from "vitest";
import { actVatRateCode, isAccommodationType, sellerIsVatPayer, vatForLine } from "../lib/vat-policy.js";
import { invoiceLockReason } from "../lib/booking-invoice-save.js";
import { calculateInvoiceTotals } from "../lib/invoice-totals.js";
import { formatInvoiceNumber } from "../lib/document-numbering.js";

describe("VAT policy", () => {
  it("uses the explicit VAT-payer flag, falling back to entity type", () => {
    expect(sellerIsVatPayer({ isVatPayer: true, type: "fop" })).toBe(true);
    expect(sellerIsVatPayer({ is_vat_payer: false, type: "tov" })).toBe(false);
    expect(sellerIsVatPayer({ type: "fop" })).toBe(false);
    expect(sellerIsVatPayer({ type: "tov" })).toBe(true);
    expect(sellerIsVatPayer(null)).toBe(false);
  });

  it("7% only for accommodation, 20% for SPA/pool and services, exempt for tourist tax / non-payers", () => {
    expect(vatForLine("accommodation", { sellerIsVatPayer: true, isAccommodation: true })).toEqual({ vatRate: 7, vatExempt: false });
    expect(vatForLine("accommodation", { sellerIsVatPayer: true, isAccommodation: isAccommodationType("spa") })).toEqual({ vatRate: 20, vatExempt: false });
    expect(vatForLine("accommodation", { sellerIsVatPayer: true, isAccommodation: isAccommodationType("pool") }).vatRate).toBe(20);
    expect(vatForLine("service", { sellerIsVatPayer: true })).toEqual({ vatRate: 20, vatExempt: false });
    expect(vatForLine("tourist_tax", { sellerIsVatPayer: true })).toEqual({ vatRate: 0, vatExempt: true });
    expect(vatForLine("accommodation", { sellerIsVatPayer: false })).toEqual({ vatRate: 0, vatExempt: true });
    expect(isAccommodationType("hotel")).toBe(true);
    expect(isAccommodationType(null)).toBe(true);
  });

  it("maps invoice lines to act rate codes without confusing exempt and 0%", () => {
    expect(actVatRateCode({ vatRate: 7 }, "20")).toBe("7");
    expect(actVatRateCode({ vatRate: 0, vatExempt: true }, "20")).toBe("exempt");
    expect(actVatRateCode({ vatRate: 0 }, "20")).toBe("exempt");
    expect(actVatRateCode({ vat_rate: "0" }, "20")).toBe("exempt");
    expect(actVatRateCode({}, "7")).toBe("7");
  });

  it("keeps the exempt marker through invoice totals", () => {
    const t = calculateInvoiceTotals([
      { description: "Туристичний збір", qty: 2, price: 30, vatRate: 0, vatExempt: true, amount: 60 },
      { description: "Проживання", qty: 1, price: 1070, vatRate: 7, amount: 1070 },
    ]);
    expect(t.items[0].vatExempt).toBe(true);
    expect(t.items[1].vatExempt).toBeUndefined();
    expect(t.taxAmount).toBe(70);
  });
});

describe("invoice lock", () => {
  it("locks paid, partly paid, invoiced-with-act and cancelled invoices", () => {
    expect(invoiceLockReason({ status: "pending", paid_amount: "0" }, false)).toBeNull();
    expect(invoiceLockReason({ status: "paid" }, false)).toBe("paid");
    expect(invoiceLockReason({ status: "pending", paidAmount: "100.00" }, false)).toBe("partially_paid");
    expect(invoiceLockReason({ status: "pending" }, true)).toBe("has_act");
    expect(invoiceLockReason({ status: "cancelled" }, false)).toBe("cancelled");
  });

  it("formats sequential invoice numbers", () => {
    expect(formatInvoiceNumber(2026, 7)).toBe("Р-2026-0007");
    expect(formatInvoiceNumber(2026, 12345)).toBe("Р-2026-12345");
  });
});
