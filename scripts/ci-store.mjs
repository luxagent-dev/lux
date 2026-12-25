// Lux CI artifacts live on the self-hosted CI machine, not in GitHub's
// artifact storage. GitHub caps that storage by monthly usage, and once the cap
// is hit every upload fails until the month ends, which stops pull request
// checks and production releases together.
//
// Layout: <root>/runs/<run id>/<name>/ holds the files and .lux-store.json.
// Writers fill <root>/tmp/<random>/ and rename it into place, so readers see a
// whole artifact or none. All Lux runner accounts share the root's group;
// entries are group-writable so any of them can replace or prune them.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import {
  chmod,
  copyFile,
  glob,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const META = ".lux-store.json";
const DAY = 86400000;
const ABANDONED_MS = 6 * 3600000;
const MAX_BYTES = 4 * 1024 ** 3;

export function storeRoot() {
  return resolve(process.env.LUX_CI_STORE || "/srv/lux-ci-store");
}
async function root() {
  const directory = storeRoot();
  try {
    assert((await stat(directory)).isDirectory());
  } catch {
    throw Error(
      `The CI artifact store at ${directory} is missing. It exists only on the self-hosted CI machine.`,
    );
  }
  return directory;
}
function runId(value = process.env.GITHUB_RUN_ID) {
  const id = Number(value);
  assert(Number.isSafeInteger(id) && id > 0, `Invalid run ID: ${value}`);
  return id;
}
function checkName(name) {
  assert.match(
    name || "",
    /^[A-Za-z0-9._-]+$/,
    `Invalid artifact name: ${name}`,
  );
  assert(name !== "." && name !== "..");
  return name;
}
async function makeDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o2770 });
  await chmod(path, 0o2770).catch(() => {});
}
// Creates each folder level with group access, regardless of the umask.
async function makeTree(base, path) {
  let current = base;
  for (const segment of path
    .split(sep)
    .filter((part) => part && part !== ".")) {
    current = join(current, segment);
    await makeDirectory(current);
  }
}
async function readMeta(directory) {
  try {
    return JSON.parse(await readFile(join(directory, META), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}
const expired = (meta, now = Date.now()) => Date.parse(meta.expiresAt) <= now;
function publicEntry(meta) {
  return {
    name: meta.name,
    runId: meta.runId,
    attempt: meta.attempt,
    createdAt: meta.createdAt,
    expiresAt: meta.expiresAt,
    size: meta.size,
    expired: expired(meta),
  };
}

// Every unexpired artifact of one workflow run, oldest first.
export async function list(run = runId()) {
  const directory = join(await root(), "runs", String(runId(run)));
  let names = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const entries = [];
  for (const name of names) {
    const meta = await readMeta(join(directory, name));
    if (meta && !expired(meta)) entries.push(publicEntry(meta));
  }
  return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function entry(run, name) {
  const directory = join(
    await root(),
    "runs",
    String(runId(run)),
    checkName(name),
  );
  // A replacement swaps two directories; a reader can land between the swaps.
  for (let attempt = 0; attempt < 10; attempt++) {
    const meta = await readMeta(directory);
    if (meta) {
      assert(
        !expired(meta),
        `The CI artifact ${name} from run ${run} has expired.`,
      );
      return { directory, meta };
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw Error(
    `The CI artifact ${name} from run ${run} is not in the CI artifact store.`,
  );
}

async function copyOut(directory, files, target) {
  for (const file of files) {
    const destination = join(target, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(directory, file), destination);
  }
}

// Copies one artifact's files into target, with their stored relative paths.
export async function get(run, name, target = ".") {
  const { directory, meta } = await entry(run, name);
  await copyOut(directory, meta.files, resolve(target));
  return publicEntry(meta);
}

// Copies each matching artifact into its own folder, like download-artifact
// with merge-multiple off.
export async function getPattern(run, pattern, target = ".") {
  const matches = (await list(run)).filter((item) =>
    matchesGlob(item.name, pattern),
  );
  for (const item of matches)
    await get(run, item.name, join(target, item.name));
  return matches;
}
function matchesGlob(name, pattern) {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}

export async function remove(run, name) {
  const directory = join(
    await root(),
    "runs",
    String(runId(run)),
    checkName(name),
  );
  await rm(directory, { recursive: true, force: true });
}

async function walk(path) {
  const info = await stat(path).catch(() => null);
  if (!info) return [];
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const files = [];
  for (const item of await readdir(path, {
    recursive: true,
    withFileTypes: true,
  }))
    if (item.isFile()) files.push(join(item.parentPath, item.name));
  return files;
}
const globbed = (segment) => /[*?[\]{}]/.test(segment);
function searchPath(pattern) {
  const segments = pattern.split(/[\\/]+/);
  const index = segments.findIndex(globbed);
  return index < 0 ? pattern : segments.slice(0, index).join(sep) || ".";
}
function commonAncestor(paths) {
  const split = paths.map((path) => path.split(sep));
  const common = [];
  for (let index = 0; index < split[0].length; index++) {
    const segment = split[0][index];
    if (split.every((parts) => parts[index] === segment)) common.push(segment);
    else break;
  }
  return common.join(sep) || sep;
}

// Resolves upload-artifact style paths: literal files and folders, globs, the
// least common ancestor of the search paths as the artifact root, and hidden
// files left out unless requested.
export async function resolveUpload(
  paths,
  { cwd = process.cwd(), includeHidden = false } = {},
) {
  const patterns = paths
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  assert(patterns.length, "No upload path was given.");
  assert(
    !patterns.some((pattern) => pattern.startsWith("!")),
    "Exclusion patterns are not supported by the CI artifact store.",
  );
  const searches = [],
    found = new Set();
  for (const pattern of patterns) {
    const absolute = resolve(cwd, pattern);
    searches.push(resolve(cwd, searchPath(pattern)));
    if (!globbed(pattern)) {
      for (const file of await walk(absolute)) found.add(file);
      continue;
    }
    for await (const match of glob(pattern, { cwd }))
      for (const file of await walk(resolve(cwd, match))) found.add(file);
  }
  const files = [...found].filter(
    (file) =>
      includeHidden ||
      !relative(cwd, file)
        .split(sep)
        .some((segment) => segment.startsWith(".")),
  );
  if (!files.length) return { root: cwd, files: [] };
  let base = commonAncestor(searches);
  if (searches.length === 1 && files.length === 1 && files[0] === searches[0])
    base = dirname(base);
  const outside = files.find((file) => relative(base, file).startsWith(".."));
  assert(!outside, `${outside} is outside the artifact root ${base}.`);
  return { root: base, files: files.sort() };
}

export async function put(
  {
    name,
    path,
    retentionDays = 14,
    overwrite = false,
    keep = false,
    ifNoFilesFound = "warn",
    includeHidden = false,
  },
  {
    run = runId(),
    attempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1),
    cwd = process.cwd(),
  } = {},
) {
  checkName(name);
  assert(["warn", "error", "ignore"].includes(ifNoFilesFound));
  const days = Number(retentionDays);
  assert(
    Number.isInteger(days) && days >= 1 && days <= 90,
    "Retention must be 1 to 90 days.",
  );
  const upload = await resolveUpload(path, { cwd, includeHidden });
  if (!upload.files.length) {
    const message = `No files were found with the provided path: ${path.trim()}. No artifact will be uploaded.`;
    if (ifNoFilesFound === "error") throw Error(message);
    if (ifNoFilesFound === "warn") console.log(`::warning::${message}`);
    return null;
  }
  const base = await root();
  const runDirectory = join(base, "runs", String(run));
  const target = join(runDirectory, name);
  const existing = await readMeta(target);
  // Several jobs may save the same files. Replacing the first copy would leave a
  // moment without one, which a reader can hit.
  const kept = (meta) => {
    console.log(`Kept the CI artifact ${name} that another job saved.`);
    return publicEntry(meta);
  };
  if (keep && existing && !expired(existing) && existing.attempt === attempt)
    return kept(existing);
  if (
    existing &&
    !expired(existing) &&
    existing.attempt === attempt &&
    !overwrite
  )
    throw Error(
      `The CI artifact ${name} already exists in run ${run} attempt ${attempt}.`,
    );
  await makeDirectory(join(base, "tmp"));
  await makeDirectory(runDirectory);
  const staging = join(base, "tmp", randomBytes(12).toString("hex"));
  await makeDirectory(staging);
  try {
    const files = [];
    let size = 0;
    for (const file of upload.files) {
      const stored = relative(upload.root, file);
      const destination = join(staging, stored);
      await makeTree(staging, dirname(stored));
      // copyFile also copies the source's group, which would replace the
      // store's shared group. A new file takes the folder's group instead.
      await pipeline(
        createReadStream(file),
        createWriteStream(destination, { mode: 0o660 }),
      );
      await chmod(destination, 0o660);
      size += (await stat(destination)).size;
      files.push(stored);
    }
    const now = new Date();
    const meta = {
      version: 1,
      name,
      runId: run,
      attempt,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + days * DAY).toISOString(),
      size,
      files,
    };
    await writeFile(join(staging, META), JSON.stringify(meta, null, 2) + "\n", {
      mode: 0o660,
    });
    await chmod(join(staging, META), 0o660);
    const trash = join(base, "tmp", `${basename(staging)}-old`);
    try {
      if (existing) await rename(target, trash);
      await rename(staging, target);
    } catch (error) {
      const other = keep && (await entry(run, name).catch(() => null));
      if (other?.meta.attempt !== attempt) throw error;
      await rm(staging, { recursive: true, force: true });
      return kept(other.meta);
    } finally {
      await rm(trash, { recursive: true, force: true });
    }
    console.log(
      `Saved CI artifact ${name}: ${files.length} files, ${size} bytes.`,
    );
    await prune({ keep: target }).catch((error) =>
      console.log(
        `::warning::The CI artifact store was not pruned: ${error.message}`,
      ),
    );
    return publicEntry(meta);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

// Removes expired artifacts, abandoned partial writes, and the oldest
// artifacts beyond the size limit. Another account's protected entry is left
// for the next prune.
export async function prune({
  keep,
  maxBytes = Number(process.env.LUX_CI_STORE_MAX_BYTES || MAX_BYTES),
} = {}) {
  const base = await root(),
    now = Date.now(),
    live = [];
  const quietly = (path) =>
    rm(path, { recursive: true, force: true }).catch(() => {});
  for (const item of await readdir(join(base, "tmp")).catch(() => [])) {
    const path = join(base, "tmp", item);
    const info = await stat(path).catch(() => null);
    if (info && now - info.mtimeMs > ABANDONED_MS) await quietly(path);
  }
  for (const run of await readdir(join(base, "runs")).catch(() => [])) {
    const runDirectory = join(base, "runs", run);
    const names = await readdir(runDirectory).catch(() => []);
    for (const name of names) {
      const directory = join(runDirectory, name);
      const meta = await readMeta(directory).catch(() => null);
      if (!meta) {
        const info = await stat(directory).catch(() => null);
        if (info && now - info.mtimeMs > ABANDONED_MS) await quietly(directory);
      } else if (expired(meta, now)) await quietly(directory);
      else live.push({ directory, meta });
    }
    // Another job may be about to save into an empty folder, so leave new ones.
    // rmdir never removes a folder that has files.
    const info = await stat(runDirectory).catch(() => null);
    if (info && now - info.mtimeMs > ABANDONED_MS)
      await rmdir(runDirectory).catch(() => {});
  }
  let total = live.reduce((sum, item) => sum + item.meta.size, 0);
  for (const item of live.sort((a, b) =>
    a.meta.createdAt.localeCompare(b.meta.createdAt),
  )) {
    if (total <= maxBytes) break;
    if (item.directory === keep) continue;
    await quietly(item.directory);
    total -= item.meta.size;
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}
async function main(args) {
  const command = args.shift();
  if (command === "put")
    return put({
      name: process.env.INPUT_NAME,
      path: process.env.INPUT_PATH || "",
      retentionDays: process.env.INPUT_RETENTION_DAYS || 14,
      overwrite: process.env.INPUT_OVERWRITE === "true",
      keep: process.env.INPUT_KEEP === "true",
      ifNoFilesFound: process.env.INPUT_IF_NO_FILES_FOUND || "warn",
      includeHidden: process.env.INPUT_INCLUDE_HIDDEN_FILES === "true",
    });
  if (command === "get") {
    const run = option(args, "--run") || process.env.GITHUB_RUN_ID;
    const target = option(args, "--dir") || ".";
    const pattern = option(args, "--pattern");
    if (pattern) {
      const matches = await getPattern(run, pattern, target);
      console.log(
        `Restored ${matches.length} CI artifacts matching ${pattern}.`,
      );
      return;
    }
    await get(run, args[0], target);
    return;
  }
  if (command === "list") {
    console.log(
      JSON.stringify(await list(args[0] || process.env.GITHUB_RUN_ID)),
    );
    return;
  }
  if (command === "remove") {
    await remove(option(args, "--run") || process.env.GITHUB_RUN_ID, args[0]);
    return;
  }
  if (command === "prune") return prune();
  throw Error("Use put, get, list, remove, or prune.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
