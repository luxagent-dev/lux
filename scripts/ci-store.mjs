/// <reference lib="esnext.disposable" />

// Lux CI artifacts live on the self-hosted CI machine, not in GitHub's
// artifact storage. GitHub caps that storage by monthly usage, and once the cap
// is hit every upload fails until the month ends, which stops pull request
// checks and production releases together.
//
// Layout: <root>/runs/<run id>/<name>/ holds the files and .lux-store.json.
// Writers fill <root>/tmp/<random>/ and rename it into place, so readers see a
// whole artifact or none. Integration jobs share a group-writable store.
// Release jobs use a separate owner-only root for the entire operation,
// including staging, replacement and pruning.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import {
  glob,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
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
function releaseArtifact(name) {
  return /^(queue-production|queue-selection|release-cleanup-audit)-/.test(
    name,
  );
}

export class ReleaseStoreError extends Error {}

function inaccessibleFolder(error) {
  if (["EACCES", "EPERM", "ENOTDIR"].includes(error.code)) return null;
  return missing(error);
}

export async function releaseStoreRoot() {
  const control = storeRoot() + "-control";
  const parent = await lstat(dirname(control)).catch(inaccessibleFolder);
  const owner = process.getuid();
  if (
    !parent?.isDirectory() ||
    (parent.uid !== 0 && parent.uid !== owner) ||
    parent.mode & 0o022
  )
    throw new ReleaseStoreError(
      "The release store needs a protected parent directory.",
    );
  const info = await lstat(control).catch(inaccessibleFolder);
  if (
    !info?.isDirectory() ||
    info.uid !== owner ||
    (info.mode & 0o7777) !== 0o700
  )
    throw new ReleaseStoreError(
      "The release store must be an owner-only directory with mode 0700.",
    );
  return control;
}

async function root(release = false) {
  if (release) return releaseStoreRoot();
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
// Open one component at a time. Keep the handle alive for every child
// operation, including the final rename and cleanup. Linux runners expose
// open descriptors through procfs. macOS uses volume and file IDs.
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
async function directory(path, create = false) {
  let created = false;
  if (create) {
    try {
      await mkdir(path, { mode: 0o2770 });
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const handle = await open(path, O_DIRECTORY | O_NOFOLLOW);
  try {
    if (created) await handle.chmod(0o2770);
    const info = await handle.stat({ bigint: true });
    return {
      path:
        process.platform === "darwin"
          ? `/.vol/${info.dev}/${info.ino}`
          : `/proc/self/fd/${handle.fd}`,
      info,
      share: () => handle.chmod(0o2770),
      [Symbol.asyncDispose]: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
function missing(error) {
  if (error.code !== "ENOENT") throw error;
  return null;
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
async function erase(path, expected) {
  const info = await lstat(path, { bigint: true }).catch(missing);
  if (!info || (expected && !sameFile(expected, info))) return;
  if (!info.isDirectory()) {
    await unlink(path);
    return;
  }
  // A restrictive umask can leave an empty folder inaccessible if the
  // writer stops between mkdir and chmod. Only rmdir can clean that up
  // from another account, and it cannot remove a nonempty folder.
  await using folder = await directory(path).catch((error) => {
    if (error.code !== "EACCES") throw error;
    return null;
  });
  if (!folder) {
    if (sameFile(info, await lstat(path, { bigint: true }))) await rmdir(path);
    return;
  }
  if (!sameFile(info, folder.info)) return;
  for (const child of await readdir(folder.path))
    await erase(join(folder.path, child));
  await rmdir(path);
}

// Retire the whole entry before unlinking its manifest. If cleanup stops,
// the next prune can recognize the leftovers without guessing what belongs
// to the store in a run folder.
async function discard(tmp, path, expected) {
  const trash = join(tmp.path, `${randomBytes(12).toString("hex")}-old`);
  const info = await lstat(path, { bigint: true }).catch(missing);
  if (!info || (expected && !sameFile(expected, info))) return;
  if (!info.isDirectory()) return erase(path, info);
  await rename(path, trash);
  // A replacement may have won the race between lstat and rename.
  if (!sameFile(info, await lstat(trash, { bigint: true }))) {
    await rename(trash, path);
    return;
  }
  await erase(trash, info);
}

// A new file inherits the store group. Set its permissions on the open file
// so a later name change cannot redirect chmod.
async function stage(parent, parts, contents) {
  const [name, ...rest] = parts;
  assert(name && name !== "." && name !== "..");
  const path = join(parent, name);
  if (rest.length) {
    await using child = await directory(path, true);
    return await stage(child.path, rest, contents);
  }
  const file = await open(path, "wx", 0o660);
  try {
    await file.chmod(0o660);
    if (Buffer.isBuffer(contents)) return await file.writeFile(contents);
    const stream = file.createWriteStream();
    await pipeline(createReadStream(contents), stream);
    return stream.bytesWritten;
  } finally {
    await file.close();
  }
}

// Resolve each component from an open parent. New output directories belong
// to the reader and do not inherit the store's group access policy.
async function descend(parent, parts, create = false) {
  const [name, ...rest] = parts;
  const path = join(parent, name);
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  if (!rest.length) return directory(path);
  await using child = await directory(path);
  return await descend(child.path, rest, create);
}
function openPath(path, create = false) {
  // macOS exposes its temporary directories through these system aliases.
  if (process.platform === "darwin")
    path = path.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1");
  return descend("/", path.split(sep).slice(1), create);
}

async function regularFile(path, singleLink = true) {
  const file = await open(path, O_NOFOLLOW | O_NONBLOCK);
  try {
    const info = await file.stat();
    assert(
      info.isFile() && (!singleLink || info.nlink === 1),
      "Expected a regular artifact file with one link.",
    );
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
async function storedMeta(folder, singleLink = false) {
  await using file = await regularFile(join(folder.path, META), singleLink);
  return JSON.parse(await file.readFile("utf8"));
}
async function checkedMeta(folder, path) {
  const name = checkName(basename(path));
  const id = runId(basename(dirname(path)));
  const meta = await storedMeta(folder, true);
  assert(
    meta?.version === 1 && meta.name === name && meta.runId === id,
    "Artifact identity mismatch.",
  );
  assert(
    Number.isSafeInteger(meta.attempt) &&
      meta.attempt > 0 &&
      Number.isSafeInteger(meta.size) &&
      meta.size >= 0 &&
      typeof meta.createdAt === "string" &&
      Number.isFinite(Date.parse(meta.createdAt)) &&
      typeof meta.expiresAt === "string" &&
      Number.isFinite(Date.parse(meta.expiresAt)),
    "Invalid artifact metadata.",
  );
  return meta;
}
async function readMeta(path) {
  await using folder = await openPath(path).catch(missing);
  return folder ? await checkedMeta(folder, path).catch(missing) : null;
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

// List one store at a time. Shared runs can still contain old release files.
export async function list(run = runId(), { release = false } = {}) {
  const directory = join(await root(release), "runs", String(runId(run)));
  let names = [];
  try {
    await using folder = await openPath(directory);
    names = await readdir(folder.path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const entries = [];
  for (const name of names) {
    if (releaseArtifact(name) !== release) continue;
    const meta = await readMeta(join(directory, name));
    if (meta?.name === name && !expired(meta)) entries.push(publicEntry(meta));
  }
  return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function entry(run, name, restore) {
  const directory = join(
    await root(releaseArtifact(name)),
    "runs",
    String(runId(run)),
    checkName(name),
  );
  // A replacement swaps two directories; a reader can land between the swaps.
  for (let attempt = 0; attempt < 10; attempt++) {
    await using folder = await openPath(directory).catch(missing);
    const meta =
      folder && (await checkedMeta(folder, directory).catch(missing));
    if (meta) {
      assert(
        !expired(meta),
        `The CI artifact ${name} from run ${run} has expired.`,
      );
      return await restore(folder, meta);
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw Error(
    `The CI artifact ${name} from run ${run} is not in the CI artifact store.`,
  );
}

function restoreFiles(files, { expected, select }) {
  assert(
    Array.isArray(files) && files.length > 0,
    "Artifact has no file list.",
  );
  const seen = new Set();
  for (const file of files) {
    assert(
      typeof file === "string" &&
        !/[\\:]/.test(file) &&
        !file.includes("\0") &&
        file
          .split("/")
          .every(
            (part) => part && part !== "." && part !== ".." && part !== META,
          ) &&
        !seen.has(file),
      "Invalid artifact file path.",
    );
    seen.add(file);
  }
  for (const file of files) {
    const parts = file.split("/");
    while (parts.length > 1) {
      parts.pop();
      assert(!seen.has(parts.join("/")), "Conflicting artifact paths.");
    }
  }
  if (expected)
    assert(
      expected.length === files.length &&
        files.every((file) => expected.includes(file)),
      "Unexpected artifact files.",
    );
  return select ? files.filter((file) => select.includes(file)) : files;
}

async function copyOut(folder, files, target) {
  for (const file of files) {
    const parts = file.split("/");
    const name = parts.pop();
    await using parent = parts.length
      ? await descend(folder.path, parts)
      : null;
    await using source = await regularFile(
      join(parent?.path ?? folder.path, name),
    );
    await using destination = await openPath(join(target, ...parts), true);
    // Replace the directory entry only after the complete file is ready.
    const staging = join(
      destination.path,
      `.lux-restore-${randomBytes(12).toString("hex")}`,
    );
    const output = await open(staging, "wx", 0o600);
    try {
      await pipeline(source.createReadStream(), output.createWriteStream());
      await rename(staging, join(destination.path, name));
    } catch (error) {
      await unlink(staging).catch(missing);
      throw error;
    } finally {
      await output.close();
    }
  }
}

// Copies one artifact's files into target, with their stored relative paths.
export async function get(run, name, target = ".", options = {}) {
  return entry(run, name, async (folder, meta) => {
    const files = restoreFiles(meta.files, options);
    await copyOut(folder, files, resolve(target));
    return publicEntry(meta);
  });
}

// Copies each matching artifact into its own folder, like download-artifact
// with merge-multiple off. Pass a directory or { dir, expected }.
export async function getPattern(run, pattern, target = ".") {
  const matches = (
    await list(run, { release: releaseArtifact(pattern) })
  ).filter((item) => matchesGlob(item.name, pattern));
  for (const item of matches)
    await get(run, item.name, join(target.dir ?? target, item.name), {
      expected: target.expected,
    });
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
  const id = String(runId(run));
  checkName(name);
  await using base = await directory(await root(releaseArtifact(name)));
  await using runs = await directory(join(base.path, "runs")).catch(missing);
  if (!runs) return;
  await using folder = await directory(join(runs.path, id)).catch(missing);
  if (!folder) return;
  await using tmp = await directory(join(base.path, "tmp"), true);
  await discard(tmp, join(folder.path, name));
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
  const id = runId(run);
  const release = releaseArtifact(name);
  const base = await root(release);
  await using store = await directory(base);
  await using tmp = await directory(join(store.path, "tmp"), true);
  await using runs = await directory(join(store.path, "runs"), true);
  await using folder = await directory(join(runs.path, String(id)), true);
  const target = join(folder.path, name);
  // Every consumer of a hosted build can copy the same app into this store.
  // Only a live copy from this attempt can stand in for our own upload.
  const reusable = (meta) =>
    keep &&
    meta.name === name &&
    meta.runId === id &&
    meta.attempt === attempt &&
    Date.parse(meta.expiresAt) > Date.now();
  await using previous = await directory(target).catch(missing);
  if (previous) {
    const existing = await storedMeta(previous);
    if (reusable(existing)) return publicEntry(existing);
    if (!expired(existing) && existing.attempt === attempt && !overwrite)
      throw Error(
        `The CI artifact ${name} already exists in run ${id} attempt ${attempt}.`,
      );
  }
  const staging = join(tmp.path, randomBytes(12).toString("hex"));
  await mkdir(staging, { mode: 0o2770 });
  await using pending = await directory(staging);
  try {
    // Another account must be able to prune even the first partial file.
    await pending.share();
    const files = [];
    let size = 0;
    for (const file of upload.files) {
      const stored = relative(upload.root, file);
      size += await stage(pending.path, stored.split(sep), file);
      files.push(stored);
    }
    const now = new Date();
    const meta = {
      version: 1,
      name,
      runId: id,
      attempt,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + days * DAY).toISOString(),
      size,
      files,
    };
    await stage(
      pending.path,
      [META],
      Buffer.from(JSON.stringify(meta, null, 2) + "\n"),
    );
    assert(sameFile(pending.info, await lstat(staging, { bigint: true })));
    const trash = `${staging}-old`;
    let retired = false;
    try {
      if (previous) {
        assert(sameFile(previous.info, await lstat(target, { bigint: true })));
        await rename(target, trash);
        retired = true;
      }
      await rename(staging, target);
    } catch (error) {
      // A concurrent writer may have published between inspection and rename.
      if (keep) {
        await using winner = await directory(target).catch(missing);
        if (winner) {
          const saved = await storedMeta(winner);
          if (reusable(saved)) {
            if (retired) await erase(trash, previous.info);
            await erase(staging, pending.info);
            return publicEntry(saved);
          }
        }
      }
      if (retired) await rename(trash, target);
      throw error;
    }
    if (previous) await erase(trash, previous.info);
    console.log(
      `Saved CI artifact ${name}: ${files.length} files, ${size} bytes.`,
    );
    await prune({ release, keep: join(base, "runs", String(id), name) }).catch(
      (error) =>
        console.log(
          `::warning::The CI artifact store was not pruned: ${error.message}`,
        ),
    );
    return publicEntry(meta);
  } catch (error) {
    await erase(staging, pending.info);
    throw error;
  }
}

// Only prune staging folders and complete store entries. A concurrent
// replacement must not inherit the age or size of the entry it replaced.
export async function prune({
  keep,
  release = false,
  maxBytes = Number(process.env.LUX_CI_STORE_MAX_BYTES || MAX_BYTES),
} = {}) {
  const base = await root(release),
    now = Date.now(),
    live = [];
  await using store = await directory(base);
  await using tmp = await directory(join(store.path, "tmp"), true);
  for (const item of await readdir(tmp.path)) {
    if (!/^[a-f0-9]{24}(-old)?$/.test(item)) continue;
    const path = join(tmp.path, item);
    const info = await lstat(path, { bigint: true }).catch(() => null);
    if (info?.isDirectory() && now - Number(info.mtimeMs) > ABANDONED_MS)
      await erase(path, info).catch(() => {});
  }
  await using runs = await directory(join(store.path, "runs")).catch(missing);
  if (!runs) return;
  for (const run of await readdir(runs.path)) {
    if (!/^[1-9][0-9]*$/.test(run)) continue;
    const path = join(runs.path, run);
    await using folder = await directory(path).catch(() => null);
    if (!folder) continue;
    for (const name of await readdir(folder.path).catch(() => [])) {
      const target = join(folder.path, name);
      await using artifact = await directory(target).catch(() => null);
      if (!artifact) continue;
      const meta = await storedMeta(artifact).catch(() => null);
      if (
        meta?.name !== name ||
        String(meta.runId) !== run ||
        typeof meta.createdAt !== "string" ||
        !Number.isSafeInteger(meta.size)
      )
        continue;
      if (expired(meta, now))
        await discard(tmp, target, artifact.info).catch(() => {});
      else live.push({ run, name, meta, info: artifact.info });
    }
    if (now - Number(folder.info.mtimeMs) > ABANDONED_MS)
      await rmdir(path).catch(() => {});
  }
  let total = live.reduce((sum, item) => sum + item.meta.size, 0);
  for (const item of live.sort((a, b) =>
    a.meta.createdAt.localeCompare(b.meta.createdAt),
  )) {
    if (total <= maxBytes) break;
    if (join(base, "runs", item.run, item.name) === keep) continue;
    await using folder = await directory(join(runs.path, item.run)).catch(
      () => null,
    );
    if (!folder) continue;
    await discard(tmp, join(folder.path, item.name), item.info).catch(() => {});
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
    const expected = [];
    while (args.includes("--file")) {
      const file = option(args, "--file");
      assert(file, "--file requires a path.");
      expected.push(file);
    }
    const options = expected.length ? { expected } : {};
    if (pattern) {
      const matches = await getPattern(run, pattern, {
        dir: target,
        ...options,
      });
      console.log(
        `Restored ${matches.length} CI artifacts matching ${pattern}.`,
      );
      return;
    }
    await get(run, args[0], target, options);
    return;
  }
  if (command === "list") {
    const release = args[0] === "--release";
    if (release) args.shift();
    console.log(
      JSON.stringify(
        await list(args[0] || process.env.GITHUB_RUN_ID, { release }),
      ),
    );
    return;
  }
  if (command === "remove") {
    await remove(option(args, "--run") || process.env.GITHUB_RUN_ID, args[0]);
    return;
  }
  if (command === "prune") return prune({ release: args[0] === "--release" });
  throw Error("Use put, get, list, remove, or prune.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
