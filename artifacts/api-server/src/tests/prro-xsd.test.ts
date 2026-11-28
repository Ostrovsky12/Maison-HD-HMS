import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { validateAgainstOfficialDpsXsd } from "../services/prro-xsd.js";

describe("official DPS XSD bundle", () => {
  it("ships check01, zrep01 and ticket01 schemas", async () => {
    for (const file of ["check01.xsd", "zrep01.xsd", "ticket01.xsd"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text).toContain("<xs:schema");
    }
  });

  it("validates a DPS sample shift opening and a ticket", async () => {
    const open = `<?xml version="1.0" encoding="windows-1251"?><CHECK xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="check01.xsd"><CHECKHEAD><DOCTYPE>100</DOCTYPE><UID>F32EE0EF-F8EE-46BD-9943-881AF3F982F5</UID><TIN>12345678</TIN><IPN>123456789012</IPN><ORGNM>ТОВ "ТЕСТ"</ORGNM><POINTNM>магазин</POINTNM><ORDERDATE>18112015</ORDERDATE><ORDERTIME>201543</ORDERTIME><ORDERNUM>1</ORDERNUM><CASHDESKNUM>19</CASHDESKNUM><CASHREGISTERNUM>4000000001</CASHREGISTERNUM><CASHIER>Семко А.М.</CASHIER><VER>1</VER></CHECKHEAD></CHECK>`;
    await expect(validateAgainstOfficialDpsXsd(open, "open_shift")).resolves.toBeUndefined();
    const ticket = `<?xml version="1.0" encoding="windows-1251"?><TICKET><UID>F32EE0EF-F8EE-46BD-9943-881AF3F982F5</UID><ORDERDATE>18112015</ORDERDATE><ORDERTIME>201543</ORDERTIME><ORDERNUM>1</ORDERNUM><ORDERTAXNUM>101234</ORDERTAXNUM><OFFLINESESSIONID>5008</OFFLINESESSIONID><OFFLINESEED>179625192271939</OFFLINESEED><VER>1</VER></TICKET>`;
    await expect(validateAgainstOfficialDpsXsd(ticket, "ticket")).resolves.toBeUndefined();
    await expect(validateAgainstOfficialDpsXsd("<CHECK><HEAD>ok</HEAD></CHECK>", "sale")).rejects.toThrow("DPS XSD validation failed");
  });
});
