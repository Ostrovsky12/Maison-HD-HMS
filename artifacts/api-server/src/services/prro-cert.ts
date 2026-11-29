/**
 * Minimal X.509 reader for Ukrainian qualified certificates (DSTU 4145 keys).
 * Node's crypto cannot be relied on for DSTU public keys, but everything the
 * checks need sits in the generic parts of the certificate: subject, issuer,
 * validity, key usage and the taxpayer codes.
 *
 * Taxpayer codes are found in either place used by Ukrainian CAs:
 *  - subjectDirectoryAttributes (2.5.29.9): DRFO 1.2.804.2.1.1.1.11.1.4.1.1,
 *    EDRPOU 1.2.804.2.1.1.1.11.1.4.2.1;
 *  - subject serialNumber "TINUA-<РНОКПП>" and organizationIdentifier
 *    "NTRUA-<ЄДРПОУ>" (ETSI EN 319 412-1 semantics).
 */

export class CertificateParseError extends Error {}

interface Node {
  tag: number;
  constructed: boolean;
  start: number;
  contentStart: number;
  end: number;
}

function read(buf: Buffer, offset: number): Node {
  if (offset + 2 > buf.length) throw new CertificateParseError("Обрізаний DER");
  const tag = buf[offset];
  let length = buf[offset + 1];
  let contentStart = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes === 0 || bytes > 4) throw new CertificateParseError("Непідтримувана довжина DER");
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + buf[offset + 2 + i];
    contentStart += bytes;
  }
  const end = contentStart + length;
  if (end > buf.length) throw new CertificateParseError("Обрізаний DER");
  return { tag, constructed: (tag & 0x20) !== 0, start: offset, contentStart, end };
}

function children(buf: Buffer, node: Node): Node[] {
  const result: Node[] = [];
  for (let offset = node.contentStart; offset < node.end;) {
    const child = read(buf, offset);
    result.push(child);
    offset = child.end;
  }
  return result;
}

const content = (buf: Buffer, node: Node) => buf.subarray(node.contentStart, node.end);

function oid(bytes: Buffer): string {
  const parts: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i++) {
    value = value * 128 + (bytes[i] & 0x7f);
    if (!(bytes[i] & 0x80)) { parts.push(value); value = 0; }
  }
  return parts.join(".");
}

function text(buf: Buffer, node: Node): string {
  const raw = content(buf, node);
  if (node.tag === 0x1e) { // BMPString
    let out = "";
    for (let i = 0; i + 1 < raw.length; i += 2) out += String.fromCharCode(raw.readUInt16BE(i));
    return out;
  }
  return raw.toString(node.tag === 0x0c ? "utf8" : "latin1");
}

function time(buf: Buffer, node: Node): Date {
  const value = content(buf, node).toString("latin1");
  const match = node.tag === 0x17
    ? value.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/)
    : value.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/);
  if (!match) throw new CertificateParseError("Некоректний час у сертифікаті");
  let year = Number(match[1]);
  if (node.tag === 0x17) year += year >= 50 ? 1900 : 2000;
  return new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? 0)));
}

const NAME_OIDS: Record<string, string> = {
  "2.5.4.3": "CN", "2.5.4.4": "SN", "2.5.4.42": "G", "2.5.4.5": "serialNumber",
  "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.10": "O", "2.5.4.11": "OU",
  "2.5.4.12": "T", "2.5.4.97": "organizationIdentifier",
};

function name(buf: Buffer, node: Node): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rdn of children(buf, node)) {
    for (const attribute of children(buf, rdn)) {
      const [type, value] = children(buf, attribute);
      if (!type || !value) continue;
      const key = NAME_OIDS[oid(content(buf, type))] ?? oid(content(buf, type));
      result[key] = text(buf, value);
    }
  }
  return result;
}

const OID_DRFO = "1.2.804.2.1.1.1.11.1.4.1.1";
const OID_EDRPOU = "1.2.804.2.1.1.1.11.1.4.2.1";
const KEY_USAGE = ["digitalSignature", "nonRepudiation", "keyEncipherment", "dataEncipherment", "keyAgreement", "keyCertSign", "cRLSign"];

export interface CertificateInfo {
  serial: string;
  subject: Record<string, string>;
  issuer: Record<string, string>;
  subjectName: string;
  issuerName: string;
  notBefore: string;
  notAfter: string;
  drfo?: string;
  edrpou?: string;
  keyUsage: string[];
  subjectKeyId?: string;
}

export function parseCertificate(input: Buffer | string): CertificateInfo {
  let der = typeof input === "string" ? Buffer.from(input, "base64") : input;
  const pem = der.toString("latin1");
  if (pem.includes("-----BEGIN CERTIFICATE-----")) {
    der = Buffer.from(pem.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ""), "base64");
  }
  const root = read(der, 0);
  if (root.tag !== 0x30) throw new CertificateParseError("Файл не є сертифікатом X.509");
  const [tbs] = children(der, root);
  if (!tbs || tbs.tag !== 0x30) throw new CertificateParseError("Файл не є сертифікатом X.509");
  const fields = children(der, tbs);
  let index = fields[0]?.tag === 0xa0 ? 1 : 0; // explicit version
  const serial = content(der, fields[index++]).toString("hex").replace(/^00/, "").toUpperCase();
  index++; // signature algorithm
  const issuer = name(der, fields[index++]);
  const [notBefore, notAfter] = children(der, fields[index++]);
  const subject = name(der, fields[index++]);
  index++; // subjectPublicKeyInfo

  const info: CertificateInfo = {
    serial, subject, issuer,
    subjectName: subject.CN ?? [subject.SN, subject.G].filter(Boolean).join(" "),
    issuerName: issuer.CN ?? issuer.O ?? "",
    notBefore: time(der, notBefore).toISOString(),
    notAfter: time(der, notAfter).toISOString(),
    keyUsage: [],
  };

  const extensionsWrapper = fields.slice(index).find(field => field.tag === 0xa3);
  if (extensionsWrapper) {
    const [extensions] = children(der, extensionsWrapper);
    for (const extension of children(der, extensions)) {
      const parts = children(der, extension);
      const id = oid(content(der, parts[0]));
      const value = content(der, parts[parts.length - 1]);
      const inner = read(value, 0);
      if (id === "2.5.29.15") {
        const bits = content(value, inner);
        const flags = bits.length > 1 ? bits[1] : 0;
        info.keyUsage = KEY_USAGE.filter((_, bit) => flags & (0x80 >> bit));
      } else if (id === "2.5.29.14") {
        info.subjectKeyId = content(value, inner).toString("hex").toUpperCase();
      } else if (id === "2.5.29.9") {
        for (const attribute of children(value, inner)) {
          const [type, set] = children(value, attribute);
          const values = set ? children(value, set) : [];
          const attributeOid = oid(content(value, type));
          const attributeValue = values[0] ? text(value, values[0]).trim() : "";
          if (attributeOid === OID_DRFO && /^\d{8,10}$/.test(attributeValue)) info.drfo = attributeValue;
          if (attributeOid === OID_EDRPOU && /^\d{8}$/.test(attributeValue)) info.edrpou = attributeValue;
        }
      }
    }
  }
  const tin = subject.serialNumber?.match(/^TINUA-(\d{8,10})$/);
  if (!info.drfo && tin) info.drfo = tin[1];
  const ntr = subject.organizationIdentifier?.match(/^NTRUA-(\d{8})$/);
  if (!info.edrpou && ntr) info.edrpou = ntr[1];
  return info;
}

/** The certificate used for signing: digitalSignature/nonRepudiation, not the encryption one. */
export function signingCertificate(certificates: CertificateInfo[]): CertificateInfo | undefined {
  return certificates.find(item => item.keyUsage.includes("digitalSignature") || item.keyUsage.includes("nonRepudiation"))
    ?? certificates.find(item => item.keyUsage.length === 0)
    ?? certificates[0];
}
