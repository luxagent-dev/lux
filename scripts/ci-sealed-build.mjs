// The app is built on GitHub's machines, and only the Mac mini can save it for
// the release. Files cross between these jobs in the Actions cache, which pull
// request workflows can read, so they cross encrypted.
//
// The build runs hundreds of packages, so the Vercel token never reaches its
// job. A second job without those packages holds the token:
//
//   build job    ask       makes a key pair, and shares its public key
//   settings job settings  encrypts the downloaded settings for that key, with
//                          a second public key that comes from the token
//   build job    receive   decrypts the settings
//   build job    seal      encrypts the finished build for the second key
//   Mac mini     open      reads the token and decrypts the build
//
// Only jobs on main can save files where these jobs look. Such a job runs the
// same packages as the build, so at worst it could read what the build can read:
// the settings, never the token.
import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const settingsFiles = [
  ".vercel/project.json",
  ".vercel/.env.production.local",
  ".vercel/seal-key",
];
const buildFiles = ["vercel-build.tgz", "vercel-build.json"];
const cipher = "aes-256-gcm";
// A sealed file starts with the salt, the sender's public key and the nonce,
// and ends with the authentication tag.
const lengths = { salt: 32, key: 32, nonce: 12, tag: 16 };
const header = lengths.salt + lengths.key + lengths.nonce;

// Binds a sealed file to its purpose, commit and workflow run.
/** @param {"settings" | "build"} purpose @param {Record<string, string | undefined>} environment */
export function sealContext(purpose, environment = process.env) {
  const { CANDIDATE, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = environment;
  assert.match(CANDIDATE || "", /^[a-f0-9]{40}$/, "A candidate is required.");
  for (const value of [GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT])
    assert.match(value || "", /^[1-9]\d*$/, "A workflow run is required.");
  return `lux-sealed-${purpose}:${CANDIDATE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT}`;
}

/** @typedef {import("node:crypto").KeyObject} KeyObject */
/** @param {Buffer} publicKey */
const importPublic = (publicKey) =>
  createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: publicKey.toString("base64url") },
    format: "jwk",
  });
/** @param {KeyObject} key */
const exportPublic = (key) =>
  Buffer.from(String(key.export({ format: "jwk" }).x), "base64url");
/** @param {Buffer} salt @param {KeyObject} publicKey */
const sealKey = (salt, publicKey) =>
  Buffer.concat([salt, exportPublic(publicKey)]).toString("base64");

// The private key that belongs to a salt. Only the token's holder can make it.
/** @param {string | undefined} token @param {string} context */
export function tokenKey(token, context) {
  assert(token && token.length >= 20, "The Vercel token is required.");
  return (/** @type {Buffer} */ salt) => {
    const seed = hkdfSync("sha256", token, salt, `${context}:key`, 32);
    // The fixed start of every X25519 private key in this format.
    const prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
    return createPrivateKey({
      key: Buffer.concat([prefix, Buffer.from(seed)]),
      format: "der",
      type: "pkcs8",
    });
  };
}
/** @param {string | undefined} token @param {string} context */
export function tokenSealKey(token, context) {
  const salt = randomBytes(lengths.salt);
  return sealKey(salt, createPublicKey(tokenKey(token, context)(salt)));
}
export function oneTimeSealKey() {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, key: sealKey(randomBytes(lengths.salt), publicKey) };
}

/** @param {KeyObject} privateKey @param {Buffer} other @param {Buffer} start @param {Buffer} recipient @param {string} context */
function fileKey(privateKey, other, start, recipient, context) {
  const shared = diffieHellman({ privateKey, publicKey: importPublic(other) });
  const salt = Buffer.concat([start, recipient]);
  return Buffer.from(hkdfSync("sha256", shared, salt, `${context}:file`, 32));
}

/** @param {Buffer} data @param {string | undefined} key @param {string} context */
export function seal(data, key, context) {
  const bytes = Buffer.from(key || "", "base64");
  assert.equal(bytes.length, 64, "The key for this file is missing.");
  const recipient = bytes.subarray(lengths.salt);
  const sender = generateKeyPairSync("x25519");
  const start = Buffer.concat([
    bytes.subarray(0, lengths.salt),
    exportPublic(sender.publicKey),
    randomBytes(lengths.nonce),
  ]);
  const encrypt = createCipheriv(
    cipher,
    fileKey(sender.privateKey, recipient, start, recipient, context),
    start.subarray(-lengths.nonce),
  );
  encrypt.setAAD(Buffer.from(context));
  return Buffer.concat([
    start,
    encrypt.update(data),
    encrypt.final(),
    encrypt.getAuthTag(),
  ]);
}

/** @param {Buffer} sealed @param {(salt: Buffer) => KeyObject} keyFor @param {string} context */
export function open(sealed, keyFor, context) {
  assert(sealed.length > header + lengths.tag, "The sealed file is cut off.");
  const start = sealed.subarray(0, header);
  try {
    const privateKey = keyFor(start.subarray(0, lengths.salt));
    const sender = start.subarray(lengths.salt, lengths.salt + lengths.key);
    const recipient = exportPublic(createPublicKey(privateKey));
    const decrypt = createDecipheriv(
      cipher,
      fileKey(privateKey, sender, start, recipient, context),
      start.subarray(-lengths.nonce),
      { authTagLength: lengths.tag },
    );
    decrypt.setAAD(Buffer.from(context));
    decrypt.setAuthTag(sealed.subarray(-lengths.tag));
    return Buffer.concat([
      decrypt.update(sealed.subarray(header, -lengths.tag)),
      decrypt.final(),
    ]);
  } catch {
    throw Error(
      "The sealed file was changed, or belongs to another run or key.",
    );
  }
}

/** @param {Buffer} data */
const digest = (data) => createHash("sha256").update(data).digest("hex");

/** @param {string} name @param {string} value */
async function output(name, value) {
  assert(process.env.GITHUB_OUTPUT, "This runs in a workflow step.");
  await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/** @template T @param {(archive: string) => Promise<T>} work */
async function withArchive(work) {
  const directory = await mkdtemp(join(tmpdir(), "lux-sealed-"));
  try {
    return await work(join(directory, "files.tar"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
/** @param {string[]} files @param {string | undefined} key @param {string} context */
const sealFiles = (files, key, context) =>
  withArchive(async (archive) => {
    execFileSync("tar", ["-cf", archive, ...files]);
    return seal(await readFile(archive), key, context);
  });
// Unpacks nothing until the whole file is checked, and then only these files.
/** @param {string[]} files @param {Buffer} data */
const unpack = (files, data) =>
  withArchive(async (archive) => {
    await writeFile(archive, data, { mode: 0o600 });
    execFileSync("tar", ["-xf", archive, ...files]);
  });

// Waits until another job of this run has saved a file in the Actions cache.
/** @param {string} key @param {string} producer */
async function waitFor(key, producer) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_REF } =
    process.env;
  const deadline = Date.now() + 240000;
  const remaining = () => {
    const ms = deadline - Date.now();
    assert(ms > 0, `The ${producer} job took too long.`);
    return ms;
  };
  const pause = () => setTimeout(Math.min(2000, remaining()));
  /** @param {string} path */
  const api = async (path) => {
    for (;;) {
      const result = spawnSync(
        "gh",
        ["api", `repos/${GITHUB_REPOSITORY}/actions/${path}`],
        {
          encoding: "utf8",
          timeout: Math.min(15000, remaining()),
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      if (result.error && result.error.code !== "ETIMEDOUT") throw result.error;
      if (!result.error && result.status === 0)
        return JSON.parse(result.stdout);
      await pause();
    }
  };
  for (;;) {
    const { jobs } = await api(
      `runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`,
    );
    const state = jobs.find((/** @type {any} */ job) => job.name === producer);
    // Look for the file after the job's state, so a finished job has saved it.
    const { actions_caches: caches } = await api(
      `caches?key=${key}&ref=${encodeURIComponent(GITHUB_REF || "")}`,
    );
    if (caches.some((/** @type {any} */ cache) => cache.key === key)) return;
    assert(
      state?.status !== "completed",
      `The ${producer} job ended without its file.`,
    );
    await pause();
  }
}

/** @param {string | undefined} mode @param {string[]} values */
async function main(mode, values) {
  const token = process.env.VERCEL_TOKEN;
  const privateKey = join(process.env.RUNNER_TEMP || "", "lux-settings-key");
  const [first, second] = /** @type {[string, string]} */ (values);
  if (mode === "wait") return waitFor(first, second);
  if (mode === "ask") {
    const own = oneTimeSealKey();
    await writeFile(
      privateKey,
      own.privateKey.export({ format: "pem", type: "pkcs8" }),
      { mode: 0o600 },
    );
    return writeFile(first, own.key);
  }
  if (mode === "settings") {
    await writeFile(
      ".vercel/seal-key",
      tokenSealKey(token, sealContext("build")),
    );
    return writeFile(
      second,
      await sealFiles(
        settingsFiles,
        await readFile(first, "utf8"),
        sealContext("settings"),
      ),
    );
  }
  if (mode === "receive") {
    const key = createPrivateKey(await readFile(privateKey, "utf8"));
    await unpack(
      settingsFiles,
      open(await readFile(first), () => key, sealContext("settings")),
    );
    await output("seal-key", await readFile(".vercel/seal-key", "utf8"));
    await rm(".vercel/seal-key");
    return rm(privateKey);
  }
  if (mode === "seal") {
    const sealed = await sealFiles(
      buildFiles,
      process.env.LUX_SEAL_KEY,
      sealContext("build"),
    );
    await writeFile(first, sealed);
    return output("sha256", digest(sealed));
  }
  assert.equal(mode, "open", "Choose ask, settings, receive, seal or open.");
  const sealed = await readFile(first);
  assert.equal(
    digest(sealed),
    process.env.LUX_SEALED_SHA256,
    "This is not the file that the build job sealed.",
  );
  const context = sealContext("build");
  await unpack(buildFiles, open(sealed, tokenKey(token, context), context));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv[2], process.argv.slice(3));
