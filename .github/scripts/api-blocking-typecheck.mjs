// Fails CI on type errors that are real runtime bugs in api-server code:
// undefined identifiers (TS2304/TS2552 — e.g. the "note is not defined" 500 on
// invoice save) and calls with the wrong number of arguments (TS2554).
// The rest of the ~800 legacy errors stay informational until cleaned up.
import { spawnSync } from "node:child_process";

const BLOCKING = new Set(["TS2304", "TS2552", "TS2554"]);
const res = spawnSync("pnpm", ["--filter", "@workspace/api-server", "exec", "tsc", "-p", "tsconfig.json", "--noEmit"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const out = `${res.stdout || ""}${res.stderr || ""}`;
const blocking = out.split("\n").filter((line) => {
  const m = line.match(/^(src\/[^(]+)\(\d+,\d+\): error (TS\d+)/);
  return m && BLOCKING.has(m[2]);
});
if (blocking.length) {
  console.error(`api-server: ${blocking.length} blocking type error(s):\n${blocking.join("\n")}`);
  process.exit(1);
}
console.log("api-server: no undefined identifiers / wrong-arity calls.");
