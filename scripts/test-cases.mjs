import assert from "node:assert/strict";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const dimensions = {
  "test/review-browser.ts": [390, 1440],
  "test/model-selection-browser.ts": [390, 1440],
  "test/compact-agents-browser.ts": [390, 1440],
  "test/review-description-browser.ts": [320, 390, 1440],
  "test/portrait-browser.ts": [320, 390, 1440],
};

export function caseValues(
  key,
  values,
  selected = process.env.LUX_TEST_CASE
    ? JSON.parse(process.env.LUX_TEST_CASE)
    : undefined,
) {
  if (!selected || !Object.hasOwn(selected, key)) return values;
  assert(
    values.includes(selected[key]),
    `Unknown ${key} case: ${selected[key]}`,
  );
  return values.filter((value) => value === selected[key]);
}

/** @returns {Array<{file: string, values: Record<string, string | number>, id: string, weight: number}>} */
export function caseTasks(kind, files) {
  return files.flatMap((file) => {
    let cases = [{}];
    if (kind === "browser" && dimensions[file])
      cases = dimensions[file].flatMap((width) =>
        ["light", "dark"].map((theme) => ({ width, theme })),
      );
    if (kind === "hosted" && file === "test/hosted-browser.ts")
      cases = [
        ...["admin", "public", "customer", "history"].map((journey) => ({
          journey,
        })),
        { journey: "token" },
        ...["openai", "anthropic", "google"].flatMap((provider) =>
          [390, 1440].map((width) => ({ journey: "named", provider, width })),
        ),
      ];
    return cases.map((values) => ({
      file,
      values,
      id: `${file}${
        Object.keys(values).length
          ? `#${Object.entries(values)
              .map(([key, value]) => `${key}=${value}`)
              .join(",")}`
          : ""
      }`,
      weight: 1 / cases.length,
    }));
  });
}

export function caseDurations(tasks, measured = {}) {
  const valid = (value) => Number.isFinite(value) && value > 0;
  const known = Object.values(measured)
    .filter(valid)
    .sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] || 1000;
  return Object.fromEntries(
    tasks.map((task) => [
      task.id,
      valid(measured[task.id])
        ? measured[task.id]
        : valid(measured[task.file])
          ? measured[task.file] * task.weight
          : fallback,
    ]),
  );
}

export function verifyCaseCoverage(expected, receipts, sourceSha) {
  const ids = expected.map((task) => task.id);
  assert.equal(new Set(ids).size, ids.length, "Duplicate expected case.");
  const actual = [];
  for (const receipt of receipts) {
    assert.equal(receipt.sourceSha, sourceSha, "Case source changed.");
    assert.equal(receipt.passed, true, "A required case partition failed.");
    actual.push(...receipt.tasks);
  }
  assert.equal(
    new Set(actual).size,
    actual.length,
    "A case ran in multiple partitions.",
  );
  assert.deepEqual(
    [...actual].sort(),
    [...ids].sort(),
    "Required case coverage is incomplete.",
  );
}

// Each case gets private outputs while reading the same immutable source and
// build. Never upload this directory wholesale: source links are deliberately
// separate from its test-results and artifacts subdirectories.
export async function caseWrappers(tasks, root = process.cwd()) {
  const base = resolve(root, ".cache/ci-cases");
  const excluded = new Set([
    ".git",
    ".cache",
    ".vercel",
    "test-results",
    "artifacts",
    "data",
  ]);
  const source = (await readdir(root)).filter(
    (name) => !excluded.has(name) && !/^\.env(?:\.|$)/.test(name),
  );
  const files = [];
  for (const task of tasks) {
    if (!Object.keys(task.values).length) {
      files.push(task.file);
      continue;
    }
    const id = createHash("sha256").update(task.id).digest("hex").slice(0, 16);
    const directory = join(base, id);
    await mkdir(directory, { recursive: true });
    for (const name of source) {
      try {
        await symlink(resolve(root, name), join(directory, name));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    const file = join(directory, "case.mjs");
    await writeFile(
      file,
      `process.env.LUX_TEST_CASE=${JSON.stringify(JSON.stringify(task.values))};process.chdir(${JSON.stringify(directory)});await import(${JSON.stringify(pathToFileURL(resolve(root, task.file)).href)});\n`,
    );
    files.push(file);
  }
  return files;
}
