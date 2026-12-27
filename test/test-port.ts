import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { caseTasks } from "../scripts/test-cases.mjs";

// Some children need their public origin before they start. Give each test
// file and each split case its own block below the Linux and macOS dynamic
// port ranges. A file can run several apps at once. Two checkouts running
// the same file on one host share its range. A busy port fails startup.
const size = 32;
function testEntries() {
  const files = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".mjs"))
    .sort()
    .map((name) => "test/" + name);
  const entries = [...files];
  for (const kind of ["browser", "hosted"])
    for (const task of caseTasks(kind, files))
      if (task.id !== task.file) entries.push(task.id);
  return entries;
}
let files: string[] | undefined;
export function portFor(entry: string, offset: number) {
  const entries = (files ??= testEntries());
  const index = entries.indexOf(entry);
  if (index < 0) throw new Error(`Unknown test entry: ${entry}`);
  const start = 12000 + index * size;
  if (offset >= size || start + size > 32768)
    throw new Error(`No test ports left for ${entry}`);
  return start + offset;
}

let used = 0;
export function testPort() {
  const entry =
    process.env.LUX_TEST_CASE_ID ?? "test/" + basename(process.argv[1] ?? "");
  return portFor(entry, used++);
}
