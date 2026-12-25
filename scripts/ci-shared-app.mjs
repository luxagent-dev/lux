import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createArchive } from "./ci-archive.mjs";

// Release jobs on GitHub's machines get the app through a cache that pull
// request workflows can read. Next writes private keys into every build, and
// this build is the one that gets deployed, so the copy gets its own keys.

/** @param {string} root */
export async function buildKeys(root) {
  const read = async (path) =>
    JSON.parse(await readFile(join(root, ".next", path), "utf8"));
  const { preview } = await read("prerender-manifest.json");
  const actions = await read("server/server-reference-manifest.json");
  const keys = [
    preview?.previewModeId,
    preview?.previewModeSigningKey,
    preview?.previewModeEncryptionKey,
    actions.encryptionKey,
  ];
  // A Next upgrade that moves a key must stop here, not share it.
  assert(
    keys.every((key) => typeof key === "string" && key.length >= 32),
    "Next's private build keys were not found where they are expected.",
  );
  return keys;
}

// A key of the same length and kind.
function throwawayKey(key) {
  if (/^[0-9a-f]+$/.test(key))
    return randomBytes(Math.ceil(key.length / 2))
      .toString("hex")
      .slice(0, key.length);
  const value = randomBytes(Buffer.from(key, "base64").length).toString(
    "base64",
  );
  assert.equal(value.length, key.length, "Unknown private key format.");
  return value;
}

// Settings that must never reach the copy, by name. Site addresses and the names
// Vercel gives a build are public. An address with a path can hold a secret.
export function privateSettings(settings) {
  return Object.entries(settings).filter(
    ([name, value]) =>
      typeof value === "string" &&
      value.length >= 8 &&
      !name.startsWith("NEXT_PUBLIC_") &&
      !(name.startsWith("VERCEL_") && !/TOKEN|SECRET|KEY/.test(name)) &&
      !/^https?:\/\/[^/@?#\s]+\/?$/.test(value),
  );
}

// An ordinary word such as "production" is public: this repository has it too.
function inRepository(value, root) {
  // The search takes each line on its own, and keys share their first lines.
  if (/[\r\n]/.test(value)) return false;
  const { status, error } = spawnSync("git", ["grep", "-qF", "-f", "-"], {
    cwd: root,
    input: value,
    stdio: ["pipe", "ignore", "ignore"],
  });
  if (error) throw error;
  assert(status === 0 || status === 1, "Could not search this repository.");
  return status === 0;
}

// Names what an archive contains, never the value itself.
export async function namesInArchive(file, named) {
  const wanted = named.flatMap(([name, value]) =>
    [...new Set([value, JSON.stringify(value).slice(1, -1)])].map((text) => ({
      name,
      bytes: Buffer.from(text),
    })),
  );
  const overlap = Math.max(1, ...wanted.map(({ bytes }) => bytes.length)) - 1;
  const found = new Set();
  const tar = spawn("tar", ["-xzOf", file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const finished = new Promise((done, fail) => {
    tar.once("error", fail);
    tar.once("close", done);
  });
  let rest = Buffer.alloc(0);
  for await (const chunk of tar.stdout) {
    const data = Buffer.concat([rest, chunk]);
    for (const { name, bytes } of wanted)
      if (data.includes(bytes)) found.add(name);
    rest = data.subarray(Math.max(0, data.length - overlap));
  }
  assert.equal(await finished, 0, `Could not read ${file}.`);
  return [...found];
}

// Archives the app with throwaway keys. The build itself is only read.
export async function createSharedArchive(
  file,
  entries,
  { settings = {}, root = process.cwd() } = {},
) {
  const keys = await buildKeys(root);
  const replacements = keys.map((key) => [key, throwawayKey(key)]);
  const stage = await mkdtemp(join(tmpdir(), "lux-shared-app-"));
  // Links everything except files that hold a key. The archive follows links.
  const copy = async (path) => {
    await mkdir(join(stage, path), { recursive: true });
    for (const entry of await readdir(join(root, path), {
      withFileTypes: true,
    })) {
      const child = join(path, entry.name);
      if (child === join(".next", "cache")) continue;
      if (entry.isDirectory()) {
        await copy(child);
        continue;
      }
      let text;
      if (entry.isFile()) {
        const data = await readFile(join(root, child));
        if (keys.some((key) => data.includes(key))) {
          text = data.toString("utf8");
          assert(data.equals(Buffer.from(text)), `${child} is not text.`);
        }
      }
      if (text === undefined)
        await symlink(resolve(root, child), join(stage, child));
      else
        await writeFile(
          join(stage, child),
          replacements.reduce(
            (value, [key, other]) => value.replaceAll(key, other),
            text,
          ),
        );
    }
  };
  try {
    await copy(".next");
    for (const entry of entries.filter((entry) => entry !== ".next")) {
      await mkdir(join(stage, entry, ".."), { recursive: true });
      await symlink(resolve(root, entry), join(stage, entry));
    }
    await createArchive(resolve(root, file), entries, { cwd: stage });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  const found = (
    await namesInArchive(resolve(root, file), [
      ...keys.map((key, index) => [`build key ${index + 1}`, key]),
      ...privateSettings(settings),
    ])
  ).filter(
    (name) =>
      !Object.hasOwn(settings, name) || !inRepository(settings[name], root),
  );
  if (found.length) {
    await rm(resolve(root, file), { force: true });
    throw Error(`The shared app copy contains ${found.join(", ")}.`);
  }
}
