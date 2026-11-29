import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCertificate, signingCertificate } from "../services/prro-cert.js";
import { certificateChecks, parseObjects } from "../services/prro-key-check.js";
import { MOCK_KEY_TYPE, MockPrroSigner, mockIdentity, unwrapMockSignature } from "../services/prro-signer.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const cashierPem = fixture("kep-cashier.pem");
const sealPem = fixture("kep-seal.pem");
const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64");
const tov = { id: 1, name: "ТОВ Тест Готель", type: "tov", edrpou: "41234567" };
const fop = { id: 2, name: "ФОП Іваненко", type: "fop", edrpou: "3012345678" };

describe("Ukrainian KEP certificate reader", () => {
  it("reads subject, validity, key usage and DRFO/EDRPOU from subjectDirectoryAttributes", () => {
    const info = parseCertificate(cashierPem);
    expect(info.subjectName).toBe("Іваненко Іван Іванович");
    expect(info.drfo).toBe("3012345678");
    expect(info.edrpou).toBe("41234567");
    expect(info.serial).toBe("1A2B3C");
    expect(info.keyUsage).toEqual(["digitalSignature", "nonRepudiation"]);
    expect(new Date(info.notAfter).getTime()).toBeGreaterThan(new Date(info.notBefore).getTime());
  });

  it("reads EDRPOU from organizationIdentifier NTRUA- and accepts DER as base64", () => {
    const der = Buffer.from(sealPem.toString().replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ""), "base64");
    const info = parseCertificate(der.toString("base64"));
    expect(info.edrpou).toBe("41234567");
    expect(info.drfo).toBeUndefined();
  });

  it("rejects files that are not certificates", () => {
    expect(() => parseCertificate(Buffer.from("not a certificate"))).toThrow();
  });

  it("prefers the signing certificate over the encryption one", () => {
    const signing = parseCertificate(cashierPem);
    const encryption = { ...signing, serial: "ENC", keyUsage: ["keyAgreement"] };
    expect(signingCertificate([encryption, signing])?.serial).toBe("1A2B3C");
  });
});

describe("certificate checks against the legal entity", () => {
  const inspection = (pem: Buffer) => ({ certificates: [parseCertificate(pem)], certificatesBase64: [b64(pem)] });
  const codes = (items: { code: string; level: string }[]) => Object.fromEntries(items.map(item => [item.code, item.level]));

  it("accepts the seal of the same TOV and the cashier of a TOV", () => {
    expect(codes(certificateChecks({ inspection: inspection(sealPem), role: "seal", entity: tov }).items)).toMatchObject({
      key_opened: "ok", certificate_valid: "ok", seal_owner_match: "ok",
    });
    expect(codes(certificateChecks({ inspection: inspection(cashierPem), role: "cashier", entity: tov }).items)).toMatchObject({
      cashier_drfo: "ok",
    });
  });

  it("flags a seal of another taxpayer, a company seal for a FOP and a cashier of another company", () => {
    expect(codes(certificateChecks({ inspection: inspection(sealPem), role: "seal", entity: { ...tov, edrpou: "87654321" } }).items))
      .toMatchObject({ seal_owner_mismatch: "error" });
    expect(codes(certificateChecks({ inspection: inspection(sealPem), role: "seal", entity: fop }).items))
      .toMatchObject({ seal_code_missing: "error" });
    expect(codes(certificateChecks({ inspection: inspection(cashierPem), role: "seal", entity: fop }).items))
      .toMatchObject({ seal_owner_match: "ok" });
    expect(codes(certificateChecks({ inspection: inspection(cashierPem), role: "cashier", entity: { ...tov, edrpou: "11111111" } }).items))
      .toMatchObject({ cashier_other_company: "warning" });
  });

  it("reports expired, not yet valid and soon expiring certificates and a missing entity code", () => {
    const info = parseCertificate(cashierPem);
    const check = (now: Date) => codes(certificateChecks({ inspection: inspection(cashierPem), role: "cashier", entity: tov, now }).items);
    expect(check(new Date(new Date(info.notAfter).getTime() + 1000))).toMatchObject({ certificate_expired: "error" });
    expect(check(new Date(new Date(info.notBefore).getTime() - 1000))).toMatchObject({ certificate_not_yet_valid: "error" });
    expect(check(new Date(new Date(info.notAfter).getTime() - 5 * 86_400_000))).toMatchObject({ certificate_expires_soon: "warning" });
    expect(codes(certificateChecks({ inspection: inspection(sealPem), role: "seal", entity: { ...tov, edrpou: null } }).items))
      .toMatchObject({ entity_code_missing: "warning" });
    expect(codes(certificateChecks({ inspection: inspection(sealPem), role: "seal", entity: { ...tov, edrpou: "123" } }).items))
      .toMatchObject({ entity_code_invalid: "warning" });
  });
});

describe("DPS Objects answer", () => {
  it("lists PRRO with their local numbers and taxpayer", () => {
    expect(parseObjects({
      TaxObjects: [{
        Id: 7, Name: "Готель", Address: "Київ", Tin: "41234567", OrgName: "ТОВ Тест Готель",
        TransactionsRegistrars: [{ NumFiscal: 4000000001, NumLocal: 3, Name: "Рецепція" }, { NumFiscal: "4000000002" }],
      }],
    })).toEqual([
      { fiscalNumber: "4000000001", localNumber: 3, name: "Рецепція", tin: "41234567", orgName: "ТОВ Тест Готель", objectName: "Готель", address: "Київ", registerId: null },
      { fiscalNumber: "4000000002", localNumber: null, name: "", tin: "41234567", orgName: "ТОВ Тест Готель", objectName: "Готель", address: "Київ", registerId: null },
    ]);
    expect(parseObjects(null)).toEqual([]);
    expect(parseObjects({ taxobjects: "x" })).toEqual([]);
  });
});

describe("mock signer with uploaded keys", () => {
  const signer = new MockPrroSigner();
  const mockKey = b64(JSON.stringify({ type: MOCK_KEY_TYPE, password: "secret" }));

  it("checks the password of a test key and reads the attached certificates", async () => {
    await expect(signer.inspect({ keyBase64: mockKey, password: "wrong", certificatesBase64: [b64(cashierPem)] }))
      .rejects.toThrow("Невірний пароль");
    const result = await signer.inspect({ keyBase64: mockKey, password: "secret", certificatesBase64: [b64(cashierPem)] });
    expect(result.certificates[0].drfo).toBe("3012345678");
    expect(result.passwordUnverified).toBeUndefined();
  });

  it("accepts a real key file with certificates without verifying its password, and needs certificates", async () => {
    const real = b64(Buffer.from([0x30, 0x82, 0x01, 0x00]));
    await expect(signer.inspect({ keyBase64: real, password: "x", certificatesBase64: [] })).rejects.toThrow("сертифікат");
    expect((await signer.inspect({ keyBase64: real, password: "x", certificatesBase64: [b64(cashierPem)] })).passwordUnverified).toBe(true);
  });

  it("signs with the signer's taxpayer codes so the mock DPS can check rights", async () => {
    const signed = await signer.signWithKey({ keyBase64: mockKey, password: "secret", certificatesBase64: [b64(cashierPem)] }, Buffer.from("{}"));
    expect(mockIdentity(unwrapMockSignature(signed).keyId)).toEqual({ drfo: "3012345678", edrpou: "41234567" });
  });
});
