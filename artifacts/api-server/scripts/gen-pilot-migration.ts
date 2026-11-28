// Prints a migration file for one ensurePilotSchema group:
//   DATABASE_URL=... tsx scripts/gen-pilot-migration.ts <group> "<header>" > migrations/00N_pilot_<group>.sql
// src/tests/pilot-migrations.test.ts checks that the files stay in sync.
import { PILOT_SCHEMA_GROUPS } from "../src/lib/pilot-schema.ts";

const [group, header] = process.argv.slice(2);
if (!PILOT_SCHEMA_GROUPS[group]) {
  console.error(`unknown group ${group}; known: ${Object.keys(PILOT_SCHEMA_GROUPS).join(", ")}`);
  process.exit(1);
}
console.log(`-- ${header}\n-- The same statements run at startup (ensurePilotSchema, group "${group}").\n-- Idempotent: safe to run repeatedly.\n`);
for (const s of PILOT_SCHEMA_GROUPS[group]) console.log(s.trim().replace(/;$/, "") + ";\n");
process.exit(0);
