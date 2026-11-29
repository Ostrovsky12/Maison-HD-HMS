import iconv from "iconv-lite";
import { FiscalServerError, DPS_ERROR, type FiscalServerTransport } from "./dps-fiscal-server.js";
import { documentHash, offlineControlNumber, parseOfflinePackage } from "./prro-offline.js";
import { MockPrroSigner, mockIdentity, unwrapMockSignature } from "./prro-signer.js";
import { decodePrroXml, xmlTag } from "./prro-xml.js";
import { validateAgainstOfficialDpsXsd } from "./prro-xsd.js";

/**
 * In-process emulation of the DPS fiscal server for development, demos and CI
 * (PRRO_MODE=mock). It implements the parts of the protocol the PRRO relies
 * on: XSD validation, continuous local numbering, shift state, Z-report before
 * shift close, fiscal numbers, offline sessions with control-number and hash
 * chain checks, and the signed TICKET answer. Documents it accepts are NOT
 * fiscal: only the mock signer's envelope is accepted.
 */

interface RegisterState {
  nextLocal: number;
  shiftOpen: boolean;
  shiftId: number;
  zrepPresent: boolean;
  testing: boolean;
  offlineSessionId: number;
  offlineSeed: string;
  offlineNextLocal: number;
  documents: Map<number, { fiscalNumber: string; xml: string; docClass: "Check" | "ZRep"; type: string }>;
  lastFiscal?: string;
  lastHash?: string;
  /** Registration data (form 1-ПРРО / 5-ПРРО) when provisioned. */
  ownerTin?: string;
  localNumber?: number;
  name?: string;
  /** РНОКПП of cashiers registered for the register; undefined = anyone. */
  cashiers?: string[];
}

export interface MockTaxpayer {
  tin: string;
  name: string;
  address?: string;
  objectName?: string;
  registers: { fiscalNumber: string; localNumber: number; name?: string; cashiers?: string[] }[];
}

type Failure = "not_sent" | "unknown_after_commit" | "unknown_before_commit";

const signer = new MockPrroSigner();

function ticket(fields: Record<string, string | number | undefined>): Buffer {
  const body = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `<${key}>${value}</${key}>`).join("");
  return iconv.encode(`<?xml version="1.0" encoding="windows-1251"?><TICKET>${body}<VER>1</VER></TICKET>`, "windows-1251");
}

export class MockFiscalServer implements FiscalServerTransport {
  private registers = new Map<string, RegisterState>();
  private fiscalCounter = 1_000_000;
  private sessionCounter = 5000;
  private failures: Failure[] = [];
  readonly received: { path: string; xml?: string }[] = [];

  private taxpayers = new Map<string, MockTaxpayer>();
  /** Explicitly provisioned taxpayers are never auto-provisioned over. */
  private explicit = new Set<string>();

  /** Register a taxpayer and its PRRO as DPS would after 1-ПРРО / 5-ПРРО. */
  provision(taxpayer: MockTaxpayer, options: { auto?: boolean } = {}): void {
    if (options.auto && this.explicit.has(taxpayer.tin)) return;
    if (!options.auto) this.explicit.add(taxpayer.tin);
    const existing = this.taxpayers.get(taxpayer.tin);
    const registers = new Map((existing?.registers ?? []).map(item => [item.fiscalNumber, item]));
    for (const item of taxpayer.registers) registers.set(item.fiscalNumber, item);
    this.taxpayers.set(taxpayer.tin, { ...existing, ...taxpayer, registers: [...registers.values()] });
    for (const item of taxpayer.registers) {
      Object.assign(this.register(item.fiscalNumber), {
        ownerTin: taxpayer.tin, localNumber: item.localNumber, name: item.name, cashiers: item.cashiers,
      });
    }
  }

  isProvisioned(tin: string): boolean {
    return this.explicit.has(tin);
  }

  private signerOf(signed?: Buffer) {
    if (!signed) return null;
    return mockIdentity(unwrapMockSignature(signed).keyId);
  }

  private mayUse(state: RegisterState, signer: { drfo?: string; edrpou?: string } | null): boolean {
    if (!signer || !state.ownerTin) return true;
    // The FOP himself, or the company seal (a certificate without a personal РНОКПП).
    if (signer.drfo === state.ownerTin || (!signer.drfo && signer.edrpou === state.ownerTin)) return true;
    if (!state.cashiers) return true;
    return !!signer.drfo && state.cashiers.includes(signer.drfo);
  }

  reset(): void {
    this.taxpayers.clear();
    this.explicit.clear();
    this.registers.clear();
    this.failures = [];
    this.received.length = 0;
  }

  /** Make the next request fail in the given way (tests and drills). */
  failNext(failure: Failure, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push(failure);
  }

  register(fiscalNumber: string): RegisterState {
    let state = this.registers.get(fiscalNumber);
    if (!state) {
      state = {
        nextLocal: 1, shiftOpen: false, shiftId: 0, zrepPresent: false, testing: false,
        offlineSessionId: ++this.sessionCounter, offlineSeed: String(100000000000000 + this.sessionCounter * 7919),
        offlineNextLocal: 1, documents: new Map(),
      };
      this.registers.set(fiscalNumber, state);
    }
    return state;
  }

  private reject(code: number, text: string): never {
    throw new FiscalServerError(`Код помилки: ${code}\r\n${text}`, "rejected", 400, code);
  }

  private async registerDocument(xml: string, offline: boolean): Promise<{ fiscalNumber: string; state: RegisterState; localNumber: number; uid?: string }> {
    const isZ = xml.includes("<ZREP ");
    await validateAgainstOfficialDpsXsd(xml, isZ ? "z_report" : "sale")
      .catch(error => this.reject(DPS_ERROR.DocumentValidationError, error.message));
    const fiscalRegister = xmlTag(xml, "CASHREGISTERNUM")!;
    const state = this.register(fiscalRegister);
    const localNumber = Number(xmlTag(xml, "ORDERNUM"));
    if (localNumber !== state.nextLocal) {
      this.reject(DPS_ERROR.CheckLocalNumberInvalid, `Некоректний локальний номер ${localNumber}, очікується ${state.nextLocal}`);
    }
    const docType = isZ ? "zrep" : xmlTag(xml, "DOCTYPE")!;
    const testing = xmlTag(xml, "TESTING") === "true";
    if (docType === "100") {
      if (state.shiftOpen) this.reject(DPS_ERROR.ShiftAlreadyOpened, "Зміну для ПРРО наразі відкрито");
      state.shiftOpen = true;
      state.shiftId += 1;
      state.zrepPresent = false;
      state.testing = testing;
    } else if (docType === "101") {
      if (!state.shiftOpen) this.reject(DPS_ERROR.ShiftNotOpened, "Зміну для ПРРО наразі не відкрито");
      if (!state.zrepPresent) this.reject(DPS_ERROR.LastDocumentMustBeZRep, "Останній документ перед закриттям зміни повинен бути Z-звітом");
      state.shiftOpen = false;
    } else if (docType === "zrep") {
      if (!state.shiftOpen) this.reject(DPS_ERROR.ShiftNotOpened, "Зміну для ПРРО наразі не відкрито");
      if (state.zrepPresent) this.reject(DPS_ERROR.ZRepAlreadyRegistered, "Z-звіт наразі зареєстрований для поточної зміни");
      state.zrepPresent = true;
    } else if (docType === "0") {
      if (!state.shiftOpen) this.reject(DPS_ERROR.ShiftNotOpened, "Зміну для ПРРО наразі не відкрито");
      if (state.testing !== testing) this.reject(DPS_ERROR.DocumentValidationError, "У зміні можуть бути лише тестові або лише фіскальні документи");
      const sub = xmlTag(xml, "DOCSUBTYPE");
      if (sub === "1" && !xmlTag(xml, "ORDERRETNUM")) this.reject(DPS_ERROR.DocumentValidationError, "ORDERRETNUM обов'язковий");
    }
    state.nextLocal += 1;
    const fiscalNumber = offline ? xmlTag(xml, "ORDERTAXNUM")! : String(++this.fiscalCounter);
    state.documents.set(localNumber, { fiscalNumber, xml, docClass: isZ ? "ZRep" : "Check", type: docType });
    state.lastFiscal = fiscalNumber;
    return { fiscalNumber, state, localNumber, uid: xmlTag(xml, "UID") };
  }

  async sendDocument(signed: Buffer): Promise<Buffer> {
    const failure = this.failures.shift();
    if (failure === "not_sent") throw new FiscalServerError("Фіскальний сервер недоступний (ECONNREFUSED)", "not_sent");
    if (failure === "unknown_before_commit") throw new FiscalServerError("Фіскальний сервер недоступний (timeout)", "unknown");
    const { content } = unwrapMockSignature(signed);
    const xml = decodePrroXml(content);
    this.received.push({ path: "/doc", xml });
    if (xmlTag(xml, "OFFLINE") === "true") this.reject(DPS_ERROR.DocumentValidationError, "Офлайн документи надсилаються пакетом");
    const target = this.register(xmlTag(xml, "CASHREGISTERNUM") ?? "");
    if (!this.mayUse(target, mockIdentity(unwrapMockSignature(signed).keyId))) {
      throw new FiscalServerError("Підписувач не зареєстрований касиром цього ПРРО", "rejected", 403);
    }
    if (target.localNumber !== undefined && Number(xmlTag(xml, "CASHDESKNUM")) !== target.localNumber) {
      this.reject(DPS_ERROR.DocumentValidationError, "Локальний номер ПРРО (CASHDESKNUM) не відповідає реєстрації");
    }
    const result = await this.registerDocument(xml, false);
    if (failure === "unknown_after_commit") throw new FiscalServerError("Фіскальний сервер недоступний (timeout)", "unknown");
    const isOpen = xmlTag(xml, "DOCTYPE") === "100" && !xml.includes("<ZREP ");
    return signer.sign("dps-fiscal-server", ticket({
      UID: result.uid, ORDERDATE: xmlTag(xml, "ORDERDATE"), ORDERTIME: xmlTag(xml, "ORDERTIME"),
      ORDERNUM: result.localNumber, ORDERTAXNUM: result.fiscalNumber,
      OFFLINESESSIONID: isOpen ? result.state.offlineSessionId : undefined,
      OFFLINESEED: isOpen ? result.state.offlineSeed : undefined,
    }));
  }

  async sendPackage(signed: Buffer): Promise<{ offlineSessionId?: string; offlineSeed?: string }> {
    const failure = this.failures.shift();
    if (failure === "not_sent") throw new FiscalServerError("Фіскальний сервер недоступний (ECONNREFUSED)", "not_sent");
    const documents = parseOfflinePackage(unwrapMockSignature(signed).content);
    let ended: RegisterState | undefined;
    for (const document of documents) {
      const xml = decodePrroXml(unwrapMockSignature(document).content);
      this.received.push({ path: "/pck", xml });
      if (xmlTag(xml, "OFFLINE") !== "true") this.reject(DPS_ERROR.PackageValidationError, "Документ пакета не є офлайн");
      const state = this.register(xmlTag(xml, "CASHREGISTERNUM")!);
      const [session, number, control] = xmlTag(xml, "ORDERTAXNUM")!.split(".");
      if (Number(session) !== state.offlineSessionId || Number(number) !== state.offlineNextLocal) {
        this.reject(DPS_ERROR.PackageValidationError, "Некоректний фіскальний номер офлайн документа");
      }
      const docType = xml.includes("<ZREP ") ? "zrep" : xmlTag(xml, "DOCTYPE")!;
      const prevDocHash = xmlTag(xml, "PREVDOCHASH");
      const expectedControl = offlineControlNumber({
        seed: state.offlineSeed, date: xmlTag(xml, "ORDERDATE")!, time: xmlTag(xml, "ORDERTIME")!,
        localNumber: Number(xmlTag(xml, "ORDERNUM")), fiscalNumber: xmlTag(xml, "CASHREGISTERNUM")!,
        cashDeskNumber: xmlTag(xml, "CASHDESKNUM")!,
        total: docType === "0" ? xml.match(/<CHECKTOTAL><SUM>([^<]+)<\/SUM>/)?.[1] : undefined,
        prevDocHash,
      });
      if (Number(control) !== expectedControl) this.reject(DPS_ERROR.PackageValidationError, "Некоректне контрольне число офлайн документа");
      const financial = docType === "zrep" || docType === "0";
      if (financial) {
        if ((state.lastHash ?? undefined) !== (prevDocHash ?? undefined)) {
          this.reject(DPS_ERROR.PackageValidationError, "Порушено ланцюжок гешів офлайн документів");
        }
        state.lastHash = documentHash(document);
      }
      if (docType === "102") {
        state.lastHash = undefined;
        if (xmlTag(xml, "REVOKELASTONLINEDOC") === "true" && state.documents.size) {
          // The last online document is revoked; its local number stays used.
          state.documents.delete(Math.max(...state.documents.keys()));
        }
      }
      if (docType === "102" || docType === "103") {
        const localNumber = Number(xmlTag(xml, "ORDERNUM"));
        if (localNumber !== state.nextLocal) this.reject(DPS_ERROR.CheckLocalNumberInvalid, "Некоректний локальний номер");
        state.nextLocal += 1;
      } else {
        await this.registerDocument(xml, true);
      }
      state.offlineNextLocal += 1;
      if (docType === "103") ended = state;
    }
    if (!ended) return {};
    ended.offlineSessionId = ++this.sessionCounter;
    ended.offlineSeed = String(100000000000000 + this.sessionCounter * 7919);
    ended.offlineNextLocal = 1;
    ended.lastHash = undefined;
    return { offlineSessionId: String(ended.offlineSessionId), offlineSeed: ended.offlineSeed };
  }

  async command<T = any>(body: Record<string, unknown>, signed?: Buffer): Promise<T | null> {
    const failure = this.failures.shift();
    if (failure === "not_sent") throw new FiscalServerError("Фіскальний сервер недоступний (ECONNREFUSED)", "not_sent");
    const request = signed ? JSON.parse(unwrapMockSignature(signed).content.toString("utf8")) : body;
    this.received.push({ path: `/cmd:${request.Command}` });
    if (request.Command === "ServerState") return { UID: request.UID, Timestamp: new Date().toISOString() } as T;
    const signer = this.signerOf(signed);
    if (request.Command === "Objects") {
      if (!signed) this.reject(DPS_ERROR.CryptographyError, "Команда потребує підпису КЕП");
      const objects = [...this.taxpayers.values()].map(taxpayer => ({
        taxpayer,
        registers: taxpayer.registers.filter(item => this.mayUse(this.register(item.fiscalNumber), signer)),
      })).filter(item => item.registers.length > 0 || item.taxpayer.tin === signer?.edrpou || item.taxpayer.tin === signer?.drfo);
      if (!objects.length) {
        throw new FiscalServerError("Сертифікат підписувача не зареєстровано у ДПС для роботи з ПРРО", "rejected", 403);
      }
      return {
        UID: request.UID,
        TaxObjects: objects.map(({ taxpayer, registers }, index) => ({
          Id: index + 1, Name: taxpayer.objectName ?? taxpayer.name, Address: taxpayer.address ?? "",
          Tin: taxpayer.tin, Ipn: "", OrgName: taxpayer.name,
          TransactionsRegistrars: registers.map(item => ({ NumFiscal: Number(item.fiscalNumber), NumLocal: item.localNumber, Name: item.name ?? "" })),
        })),
      } as T;
    }
    const state = this.register(String(request.NumFiscal));
    if (!this.mayUse(state, signer)) {
      throw new FiscalServerError("Підписувач не зареєстрований касиром цього ПРРО", "rejected", 403);
    }
    if (request.Command === "TransactionsRegistrarState") {
      return {
        UID: request.UID, ShiftState: state.shiftOpen ? 1 : 0, ShiftId: state.shiftId,
        ZRepPresent: state.zrepPresent, Testing: state.testing, NextLocalNum: state.nextLocal,
        LastFiscalNum: state.lastFiscal ?? null, OfflineSupported: true,
        OfflineSessionId: state.offlineSessionId, OfflineSeed: state.offlineSeed,
        OfflineNextLocalNum: state.offlineNextLocal, OfflineSessionDuration: 0, OfflineSessionsMonthlyDuration: 0,
      } as T;
    }
    if (request.Command === "DocumentInfoByLocalNum") {
      const document = state.documents.get(Number(request.NumLocal));
      if (!document) return null;
      return {
        UID: request.UID, NumFiscal: document.fiscalNumber, DocClass: document.docClass,
        Revoked: false, Storned: false,
      } as T;
    }
    if (request.Command === "Check" || request.Command === "ZRep") {
      const document = [...state.documents.values()].find(item => item.fiscalNumber === String(request.NumFiscal));
      return document ? { UID: request.UID, Xml: document.xml } as T : null;
    }
    if (request.Command === "LastShiftTotals") {
      return { UID: request.UID, ShiftState: state.shiftOpen ? 1 : 0, ZRepPresent: state.zrepPresent } as T;
    }
    this.reject(DPS_ERROR.NoContent, `Команда ${request.Command} не підтримується mock-сервером`);
  }
}

export const mockFiscalServer = new MockFiscalServer();
