import assert from "node:assert/strict";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const signInJourneys = ["forms", "desktop", "phone", "recovery"];

// The longest files run in parts that share nothing, so that they can run at the
// same time. A file asks for its parts with testParts. A direct run does them all.
const parts = {
  "test/homepage-browser.ts": [
    "hero",
    "page",
    "account",
    "footer",
    "sections",
    "links",
  ],
  "test/search-pages-browser.ts": ["pages", "replays", "firefox", "looks"],
  "test/next-address-browser.ts": ["links", "member", "personal", "company"],
  "test/finding-beside-list-browser.ts": [
    "personal",
    "company",
    "drafts",
    "pages",
  ],
  "test/finding-list-filters-browser.ts": ["personal", "viewer"],
};

const dimensions = {
  "test/design-explorer-browser.ts": [390, 1440],
  "test/review-description-browser.ts": [390, 1440],
  "test/portrait-browser.ts": [390, 1440],
};

// A release checks every value of each list, such as each width and each color
// scheme, but not every pair of them. The run outside releases and a run on your
// own computer check every pair. LUX_TEST_MATRIX makes the choice.
/**
 * @template const A
 * @template const B
 * @param {readonly A[]} first
 * @param {readonly B[]} second
 * @returns {(readonly [A, B])[]}
 */
export function releaseCases(first, second, matrix = testMatrix()) {
  if (matrix === "full")
    return first.flatMap((a) =>
      second.map((b) => /** @type {const} */ ([a, b])),
    );
  return Array.from(
    { length: Math.max(first.length, second.length) },
    (_, i) =>
      /** @type {const} */ ([
        first[i % first.length],
        second[i % second.length],
      ]),
  );
}

/**
 * Splits values between journeys that otherwise do the same, such as one for each workspace. A
 * release takes each value in one of them; the full matrix takes each value in all of them.
 * @template T
 * @param {readonly T[]} values
 * @param {number} journey Which one this is, from 0.
 */
export function releaseShare(
  values,
  journey,
  journeys = 2,
  matrix = testMatrix(),
) {
  return matrix === "full"
    ? values
    : values.filter((_, i) => i % journeys === journey);
}

/**
 * Screen widths. A release takes the narrowest, where most things break first, and the widest. The
 * full matrix takes them all.
 * @param {readonly number[]} widths
 */
export function releaseWidths(widths, matrix = testMatrix()) {
  return matrix === "full"
    ? widths
    : [...new Set([Math.min(...widths), Math.max(...widths)])];
}

export function testMatrix(env = process.env) {
  const matrix =
    env.LUX_TEST_MATRIX ||
    (env.LUX_RELEASE_TESTS === "true" ? "release" : "full");
  assert(
    ["release", "full"].includes(matrix),
    "LUX_TEST_MATRIX must be release or full.",
  );
  return matrix;
}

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

/** @returns {Set<string>} */
export const testParts = (file) => new Set(caseValues("part", parts[file]));

/** @returns {Array<{file: string, values: Record<string, string | number>, id: string, weight: number}>} */
export function caseTasks(kind, files) {
  return files.flatMap((file) => {
    let cases = [{}];
    if (kind === "browser" && dimensions[file])
      cases = releaseCases(dimensions[file], ["light", "dark"]).map(
        ([width, theme]) => ({ width, theme }),
      );
    if (parts[file]) cases = parts[file].map((part) => ({ part }));
    if (kind === "hosted" && file === "test/hosted-browser.ts")
      cases = ["customer", "token", "named"].map((journey) => ({ journey }));
    if (kind === "hosted" && file === "test/sign-in-page-browser.ts")
      cases = signInJourneys.map((journey) => ({ journey }));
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
  // These arrive after the tests start. A link may point to a file to come.
  if (process.env.LUX_CI_APP_READY)
    for (const name of [".next", "dist", "next-build.json"])
      if (!source.includes(name)) source.push(name);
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
