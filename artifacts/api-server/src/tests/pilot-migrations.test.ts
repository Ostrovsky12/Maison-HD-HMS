// migrations/*_pilot_*.sql must contain exactly what ensurePilotSchema runs at startup.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PILOT_SCHEMA_GROUPS } from "../lib/pilot-schema.js";

const dir = join(__dirname, "..", "..", "migrations");
const norm = (s: string) => s.replace(/\s+/g, " ").trim().replace(/;$/, "");

describe("pilot migrations mirror ensurePilotSchema", () => {
  const files = readdirSync(dir).filter((f) => /_pilot_.*\.sql$/.test(f));
  const sql = norm(files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n"));
  for (const [group, statements] of Object.entries(PILOT_SCHEMA_GROUPS)) {
    it(`group ${group} is in a migration file`, () => {
      for (const st of statements) expect(sql).toContain(norm(st));
    });
  }
});
