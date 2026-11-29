import { createHash } from "node:crypto";
import { CertificateParseError, parseCertificate, signingCertificate, type CertificateInfo } from "./prro-cert.js";
import { loadStoredKey, materialOf, parseStoredKeyRef, StoredKeyError, type KeyMaterial } from "./prro-key-store.js";

export class PrroSigningError extends Error {}

export interface KeyInspection {
  certificates: CertificateInfo[];
  certificatesBase64: string[];
  /** Set when the password could not be verified (mock mode with a real key file). */
  passwordUnverified?: boolean;
}

type SignScope = { organizationId: number; legalEntityId: number; registerId: number; userId?: number };

function parseAll(certificatesBase64: string[]): CertificateInfo[] {
  return certificatesBase64.map(item => {
    try {
      return parseCertificate(item);
    } catch (error) {
      if (error instanceof CertificateParseError) throw new PrroSigningError(`Сертифікат не прочитано: ${error.message}`);
      throw error;
    }
  });
}

export interface PrroSigner {
  sign(keyId: string, content: Buffer, scope?: {
    organizationId: number;
    legalEntityId: number;
    registerId: number;
    userId?: number;
  }): Promise<Buffer>;
  authorize(keyId: string, scope: {
    organizationId: number;
    legalEntityId: number;
    registerId: number;
  }): Promise<{ publicKeyId: string }>;
  verify(signedContent: Buffer): Promise<Buffer>;
  /** Opens a key container uploaded in settings and returns its certificates. */
  inspect(material: KeyMaterial): Promise<KeyInspection>;
  signWithKey(material: KeyMaterial, content: Buffer, scope?: SignScope): Promise<Buffer>;
}

const keyPayload = (material: KeyMaterial) => ({
  keyBase64: material.keyBase64,
  password: material.password,
  certificatesBase64: material.certificatesBase64,
  fileName: material.fileName ?? undefined,
});

/**
 * Delegates CAdES signing to a separately operated signer/HSM agent. The API
 * server stores only key IDs and signed public documents, never private keys.
 */
export class RemotePrroSigner implements PrroSigner {
  constructor(
    private readonly endpoint = process.env.PRRO_SIGNER_URL,
    private readonly authToken = process.env.PRRO_SIGNER_AUTH_TOKEN,
  ) {}

  private configuration(): { endpoint: string; authToken: string } {
    if (!this.endpoint) throw new PrroSigningError("PRRO_SIGNER_URL is not configured");
    if (!this.authToken) throw new PrroSigningError("PRRO_SIGNER_AUTH_TOKEN is not configured");
    return { endpoint: this.endpoint, authToken: this.authToken };
  }

  async sign(keyId: string, content: Buffer, scope?: {
    organizationId: number;
    legalEntityId: number;
    registerId: number;
    userId?: number;
  }): Promise<Buffer> {
    const configuration = this.configuration();
    if (!keyId || keyId.length > 255) {
      throw new PrroSigningError("Invalid signer key ID");
    }
    const response = await fetch(new URL("/v1/sign/cades", configuration.endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${configuration.authToken}`,
      },
      body: JSON.stringify({
        keyId,
        contentBase64: content.toString("base64"),
        contentSha256: createHash("sha256").update(content).digest("hex"),
        detached: false,
        scope,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new PrroSigningError(`Signer returned HTTP ${response.status}`);
    }
    const result = await response.json() as { signatureBase64?: unknown };
    if (typeof result.signatureBase64 !== "string" || !result.signatureBase64) {
      throw new PrroSigningError("Signer returned an invalid response");
    }
    return Buffer.from(result.signatureBase64, "base64");
  }

  async authorize(keyId: string, scope: {
    organizationId: number;
    legalEntityId: number;
    registerId: number;
  }): Promise<{ publicKeyId: string }> {
    const configuration = this.configuration();
    const response = await fetch(new URL("/v1/keys/authorize", configuration.endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${configuration.authToken}`,
      },
      body: JSON.stringify({ keyId, scope }),
      signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json() as { authorized?: boolean; publicKeyId?: string };
    if (!response.ok || result.authorized !== true || !result.publicKeyId) {
      throw new PrroSigningError("Signer did not authorize this key for the fiscal scope");
    }
    return { publicKeyId: result.publicKeyId };
  }

  private async post(path: string, body: unknown): Promise<any> {
    const configuration = this.configuration();
    const response = await fetch(new URL(path, configuration.endpoint), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${configuration.authToken}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).catch(error => { throw new PrroSigningError(`Сервіс підпису КЕП недоступний: ${(error as Error).message}`); });
    const result = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof result.error === "string" ? result.error : `Сервіс підпису повернув HTTP ${response.status}`;
      throw new PrroSigningError(message);
    }
    return result;
  }

  async inspect(material: KeyMaterial): Promise<KeyInspection> {
    const result = await this.post("/v1/keys/inspect", { key: keyPayload(material) });
    const certificatesBase64 = Array.isArray(result.certificatesBase64)
      ? result.certificatesBase64.filter((item: unknown): item is string => typeof item === "string")
      : [];
    if (!certificatesBase64.length) throw new PrroSigningError("Сервіс підпису не повернув сертифікатів ключа");
    return { certificatesBase64, certificates: parseAll(certificatesBase64) };
  }

  async signWithKey(material: KeyMaterial, content: Buffer, scope?: SignScope): Promise<Buffer> {
    const result = await this.post("/v1/sign/cades", {
      key: keyPayload(material),
      contentBase64: content.toString("base64"),
      contentSha256: createHash("sha256").update(content).digest("hex"),
      detached: false,
      scope,
    });
    if (typeof result.signatureBase64 !== "string" || !result.signatureBase64) {
      throw new PrroSigningError("Signer returned an invalid response");
    }
    return Buffer.from(result.signatureBase64, "base64");
  }

  async verify(signedContent: Buffer): Promise<Buffer> {
    const configuration = this.configuration();
    const response = await fetch(new URL("/v1/verify/cades", configuration.endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${configuration.authToken}`,
      },
      body: JSON.stringify({ signatureBase64: signedContent.toString("base64") }),
      signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json() as { valid?: boolean; contentBase64?: string };
    if (!response.ok || result.valid !== true || !result.contentBase64) {
      throw new PrroSigningError("DPS signed response could not be verified");
    }
    return Buffer.from(result.contentBase64, "base64");
  }
}

const MOCK_PREFIX = Buffer.from("MAISON-MOCK-CADES\n", "latin1");

/**
 * Development / CI signer (PRRO_MODE=mock). It only wraps the content in a
 * recognizable envelope: the fiscal server rejects it, and the mock fiscal
 * server accepts only this envelope, so mock documents can never become
 * fiscal by accident.
 */
export class MockPrroSigner implements PrroSigner {
  async sign(keyId: string, content: Buffer): Promise<Buffer> {
    if (!keyId) throw new PrroSigningError("Invalid signer key ID");
    const header = Buffer.from(`${keyId}\n`, "utf8");
    return Buffer.concat([MOCK_PREFIX, header, content]);
  }

  async authorize(keyId: string): Promise<{ publicKeyId: string }> {
    if (!keyId) throw new PrroSigningError("Invalid signer key ID");
    return { publicKeyId: `mock:${keyId}` };
  }

  async verify(signedContent: Buffer): Promise<Buffer> {
    return unwrapMockSignature(signedContent).content;
  }

  /**
   * Accepts a test key (JSON, see MOCK_KEY_TYPE) whose password is checked, or
   * any real key file together with its certificates (password not checked).
   */
  async inspect(material: KeyMaterial): Promise<KeyInspection> {
    const mockKey = parseMockKey(material.keyBase64);
    if (mockKey) {
      if (mockKey.password !== material.password) throw new PrroSigningError("Невірний пароль до ключа КЕП");
      const certificatesBase64 = material.certificatesBase64.length ? material.certificatesBase64 : (mockKey.certificatesBase64 ?? []);
      const certificates = certificatesBase64.length ? parseAll(certificatesBase64) : [{
        serial: mockKey.serial ?? "MOCK", subject: { CN: mockKey.subjectName ?? "Тестовий підписувач" }, issuer: { CN: "Тестовий ЦСК" },
        subjectName: mockKey.subjectName ?? "Тестовий підписувач", issuerName: "Тестовий ЦСК",
        notBefore: mockKey.notBefore ?? new Date(Date.now() - 86_400_000).toISOString(),
        notAfter: mockKey.notAfter ?? new Date(Date.now() + 365 * 86_400_000).toISOString(),
        drfo: mockKey.drfo, edrpou: mockKey.edrpou, keyUsage: ["digitalSignature", "nonRepudiation"],
      }];
      return { certificates, certificatesBase64 };
    }
    if (!material.certificatesBase64.length) {
      throw new PrroSigningError("У тестовому режимі додайте до ключа файли сертифікатів (.cer) або використайте тестовий ключ");
    }
    return { certificates: parseAll(material.certificatesBase64), certificatesBase64: material.certificatesBase64, passwordUnverified: true };
  }

  async signWithKey(material: KeyMaterial, content: Buffer): Promise<Buffer> {
    const { certificates } = await this.inspect(material);
    const certificate = signingCertificate(certificates);
    return this.sign(mockIdentityKey(certificate?.drfo, certificate?.edrpou), content);
  }
}

export const MOCK_KEY_TYPE = "maison-mock-kep";

interface MockKey {
  type: typeof MOCK_KEY_TYPE;
  password: string;
  subjectName?: string;
  drfo?: string;
  edrpou?: string;
  serial?: string;
  notBefore?: string;
  notAfter?: string;
  certificatesBase64?: string[];
}

function parseMockKey(keyBase64: string): MockKey | null {
  try {
    const value = JSON.parse(Buffer.from(keyBase64, "base64").toString("utf8"));
    return value && value.type === MOCK_KEY_TYPE && typeof value.password === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Mock signatures made with a stored key carry the signer's taxpayer codes. */
export const mockIdentityKey = (drfo?: string, edrpou?: string) => `mock-key:${drfo ?? ""}:${edrpou ?? ""}`;

export function mockIdentity(keyId: string): { drfo?: string; edrpou?: string } | null {
  const match = keyId.match(/^mock-key:(\d*):(\d*)$/);
  return match ? { drfo: match[1] || undefined, edrpou: match[2] || undefined } : null;
}

export function isMockSignature(signed: Buffer): boolean {
  return signed.subarray(0, MOCK_PREFIX.length).equals(MOCK_PREFIX);
}

export function unwrapMockSignature(signed: Buffer): { keyId: string; content: Buffer } {
  if (!isMockSignature(signed)) throw new PrroSigningError("Not a mock PRRO signature");
  const rest = signed.subarray(MOCK_PREFIX.length);
  const newline = rest.indexOf(0x0a);
  if (newline < 0) throw new PrroSigningError("Malformed mock PRRO signature");
  return { keyId: rest.subarray(0, newline).toString("utf8"), content: rest.subarray(newline + 1) };
}

export type PrroMode = "production" | "mock";

/** PRRO_MODE=mock uses the mock signer and the in-process mock fiscal server. */
export function prroMode(): PrroMode {
  return process.env.PRRO_MODE === "mock" ? "mock" : "production";
}

const remoteSigner = new RemotePrroSigner();
const mockSigner = new MockPrroSigner();

const active = (): PrroSigner => (prroMode() === "mock" ? mockSigner : remoteSigner);

async function storedKey(ref: string, scope?: { organizationId?: number; legalEntityId?: number }) {
  try {
    return await loadStoredKey(ref, scope);
  } catch (error) {
    if (error instanceof StoredKeyError) throw new PrroSigningError(error.message);
    throw error;
  }
}

/**
 * Resolved per call so tests and deployments can switch PRRO_MODE. Key
 * references "db:<id>" point to keys uploaded in the establishment settings;
 * their material is decrypted here and passed to the signer.
 */
export const prroSigner: PrroSigner = {
  async sign(keyId, content, scope) {
    if (parseStoredKeyRef(keyId)) {
      const row = await storedKey(keyId, scope);
      return active().signWithKey(materialOf(row), content, scope);
    }
    return active().sign(keyId, content, scope);
  },
  async authorize(keyId, scope) {
    if (parseStoredKeyRef(keyId)) {
      const row = await storedKey(keyId, scope);
      if (row.validTo && row.validTo.getTime() < Date.now()) throw new PrroSigningError("Строк дії сертифіката КЕП минув");
      if (row.validFrom && row.validFrom.getTime() > Date.now()) throw new PrroSigningError("Сертифікат КЕП ще не набув чинності");
      if (row.status === "error") throw new PrroSigningError("Ключ КЕП не пройшов перевірку. Перевірте його в налаштуваннях ПРРО");
      return { publicKeyId: keyId };
    }
    return active().authorize(keyId, scope);
  },
  verify: (...args) => active().verify(...args),
  inspect: (...args) => active().inspect(...args),
  signWithKey: (...args) => active().signWithKey(...args),
};