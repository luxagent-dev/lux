import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
export async function cliEvaluationFiles(fixed = false) {
  const broken = await readFile(
    new URL("./count-customers.cjs", import.meta.url),
    "utf8",
  );
  assert(broken.includes("rows.slice(1, -1)"));
  const source = fixed
    ? broken.replace("rows.slice(1, -1)", "rows.slice(1)")
    : broken;
  return [
    {
      path: "/workspace/inputs/count-customers.cjs",
      bytes: Buffer.from(source),
    },
    {
      path: "/workspace/inputs/customers.csv",
      bytes: Buffer.from("name\nAlice\nBob\n"),
    },
  ];
}
