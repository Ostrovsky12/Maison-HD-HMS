import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { decodePrroXml, xmlTag } from "./prro-xml.js";

/**
 * HTTP client of the DPS fiscal server for software PRRO (protocol ЄВПЕЗ).
 *
 *   POST <base>/doc  signed document (application/octet-stream) -> signed TICKET
 *   POST <base>/pck  signed offline package                     -> JSON / "OK"
 *   POST <base>/cmd  JSON command, signed when the command requires KEP
 *
 * Production: https://fs.tax.gov.ua:8643/fs (PRRO_DPS_FS_URL overrides).
 * Test documents (<TESTING>true</TESTING>) go to the same server; they get
 * fiscal numbers but are not fiscal.
 *
 * Outcome classification is the basis of offline mode and retries:
 *   not_sent  – the request did not reach the server (DNS, refused, 503):
 *               safe to resend or to re-create the document offline;
 *   unknown   – the server may have registered the document (timeout after
 *               connect, reset, 5xx): must be reconciled, never blindly resent;
 *   rejected  – the server answered with an error (4xx / ERRORCODE).
 */

export const DEFAULT_FISCAL_SERVER_URL = "https://fs.tax.gov.ua:8643/fs";

export type FiscalOutcome = "not_sent" | "unknown" | "rejected";

/** ErrorCode of the fiscal server (subset used for decisions). */
export const DPS_ERROR = {
  ShiftAlreadyOpened: 4,
  ShiftNotOpened: 5,
  LastDocumentMustBeZRep: 6,
  CheckLocalNumberInvalid: 7,
  ZRepAlreadyRegistered: 8,
  DocumentValidationError: 9,
  PackageValidationError: 10,
  CryptographyError: 12,
  NoContent: 13,
} as const;

export class FiscalServerError extends Error {
  constructor(
    message: string,
    readonly outcome: FiscalOutcome,
    readonly httpStatus?: number,
    readonly errorCode?: number,
  ) {
    super(message);
  }
  /** Network-level failures where retry after a delay is reasonable. */
  get retryable(): boolean {
    return this.outcome === "not_sent";
  }
}

export interface FiscalTicket {
  uid?: string;
  localNumber?: number;
  fiscalNumber?: string;
  offlineSessionId?: string;
  offlineSeed?: string;
  errorCode?: number;
  errorText?: string;
  xml: string;
}

export interface RegistrarState {
  ShiftState?: number;
  ShiftId?: number;
  OpenShiftFiscalNum?: string;
  ZRepPresent?: boolean;
  Testing?: boolean;
  NextLocalNum?: number;
  LastFiscalNum?: string | null;
  OfflineSupported?: boolean;
  OfflineSessionId?: number | string | null;
  OfflineSeed?: number | string | null;
  OfflineNextLocalNum?: number | null;
  OfflineSessionDuration?: number | null;
  OfflineSessionsMonthlyDuration?: number | null;
  [key: string]: unknown;
}

export interface FiscalServerTransport {
  sendDocument(signed: Buffer): Promise<Buffer>;
  sendPackage(signed: Buffer): Promise<{ offlineSessionId?: string; offlineSeed?: string }>;
  command<T = any>(body: Record<string, unknown>, signed?: Buffer): Promise<T | null>;
}

const NOT_SENT_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function causeCode(error: unknown): string | undefined {
  let current: any = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current.code === "string") return current.code;
    current = current.cause;
  }
  return undefined;
}

/** "Код помилки: 9 DocumentValidationError\r\n<text>" */
export function parseServerError(text: string): { code?: number; message: string } {
  const match = text.match(/(?:Код помилки|Error code)\s*:\s*(\d+)/i);
  return { code: match ? Number(match[1]) : undefined, message: text.trim().slice(0, 2000) || "Помилка фіскального сервера" };
}

export function parseTicket(content: Buffer): FiscalTicket {
  const xml = decodePrroXml(content);
  if (!xml.includes("<TICKET")) throw new FiscalServerError("Фіскальний сервер повернув не квитанцію", "unknown");
  const errorCode = xmlTag(xml, "ERRORCODE");
  const localNumber = xmlTag(xml, "ORDERNUM");
  return {
    xml,
    uid: xmlTag(xml, "UID"),
    localNumber: localNumber ? Number(localNumber) : undefined,
    fiscalNumber: xmlTag(xml, "ORDERTAXNUM"),
    offlineSessionId: xmlTag(xml, "OFFLINESESSIONID"),
    offlineSeed: xmlTag(xml, "OFFLINESEED"),
    errorCode: errorCode ? Number(errorCode) : undefined,
    errorText: xmlTag(xml, "ERRORTEXT"),
  };
}

export class DpsFiscalServerClient implements FiscalServerTransport {
  constructor(
    private readonly baseUrl = process.env.PRRO_DPS_FS_URL || DEFAULT_FISCAL_SERVER_URL,
    private readonly timeoutMs = Number(process.env.PRRO_DPS_TIMEOUT_MS ?? 20_000),
  ) {}

  private async post(path: string, body: Buffer | string, contentType: string): Promise<Buffer> {
    if (Buffer.byteLength(body) > 200 * 1024) {
      throw new FiscalServerError("Розмір повідомлення перевищує 200 КБ", "not_sent");
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body: typeof body === "string" ? body : new Uint8Array(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const code = causeCode(error);
      const outcome: FiscalOutcome = code && NOT_SENT_CODES.has(code) ? "not_sent" : "unknown";
      throw new FiscalServerError(
        `Фіскальний сервер недоступний (${code ?? (error as Error)?.name ?? "network"})`, outcome,
      );
    }
    let data = Buffer.from(await response.arrayBuffer());
    if (response.headers.get("content-encoding") === "gzip" && data[0] === 0x1f) data = gunzipSync(data);
    if (response.status === 204) return Buffer.alloc(0);
    if (!response.ok) {
      const parsed = parseServerError(data.toString("utf8"));
      const outcome: FiscalOutcome = response.status === 503 ? "not_sent"
        : response.status >= 500 ? "unknown" : "rejected";
      throw new FiscalServerError(parsed.message, outcome, response.status, parsed.code);
    }
    return data;
  }

  /** Register a signed check / Z-report; returns the signed ticket. */
  async sendDocument(signed: Buffer): Promise<Buffer> {
    return this.post("/doc", signed, "application/octet-stream");
  }

  async sendPackage(signed: Buffer): Promise<{ offlineSessionId?: string; offlineSeed?: string }> {
    const data = (await this.post("/pck", signed, "application/octet-stream")).toString("utf8").trim();
    if (!data || data.toUpperCase() === "OK" || data === "\"OK\"") return {};
    const json = JSON.parse(data);
    return {
      offlineSessionId: json.OfflineSessionId != null ? String(json.OfflineSessionId) : undefined,
      offlineSeed: json.OfflineSeed != null ? String(json.OfflineSeed) : undefined,
    };
  }

  /**
   * Commands. `signed` is the KEP-signed JSON for commands that require it
   * (TransactionsRegistrarState, LastShiftTotals, DocumentInfoByLocalNum, ...).
   */
  async command<T = any>(body: Record<string, unknown>, signed?: Buffer): Promise<T | null> {
    const data = signed
      ? await this.post("/cmd", signed, "application/octet-stream")
      : await this.post("/cmd", JSON.stringify(body), "application/json; charset=UTF-8");
    if (!data.length) return null;
    const json = JSON.parse(data.toString("utf8"));
    if (json && typeof json === "object" && json.ErrorCode) {
      throw new FiscalServerError(String(json.ErrorMessage || "Помилка команди"), "rejected", 200, Number(json.ErrorCode));
    }
    return json as T;
  }
}

export const commandUid = () => randomUUID();
