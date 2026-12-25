// The app is built on GitHub's machines, but only the Mac mini can save it for
// the release. It crosses in the Actions cache, which pull request workflows
// can read, so it crosses encrypted.
//
// key   reads the Vercel token before any package of the build runs, and gives
//       the build a public key that works for this run only.
// seal  encrypts the finished build with that key. It needs no secret, so the
//       token never returns to a machine that ran the build.
// open  reads the token again, on the Mac mini, and decrypts the build.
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
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const files = ["vercel-build.tgz", "vercel-build.json"];
const cipher = "aes-256-gcm";
// The sealed file starts with the salt, the sender's public key and the nonce,
// and ends with the authentication tag.
const lengths = { salt: 32, sender: 32, nonce: 12, tag: 16 };
const header = lengths.salt + lengths.sender + lengths.nonce;

// Binds a sealed build to its commit and workflow run.
/** @param {Record<string, string | undefined>} environment */
export function sealContext(environment = process.env) {
  const { CANDIDATE, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = environment;
  assert.match(CANDIDATE || "", /^[a-f0-9]{40}$/, "A candidate is required.");
  for (const value of [GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT])
    assert.match(value || "", /^[1-9]\d*$/, "A workflow run is required.");
  return `lux-sealed-build:${CANDIDATE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT}`;
}

/** @param {Buffer} publicKey */
const importPublic = (publicKey) =>
  createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: publicKey.toString("base64url") },
    format: "jwk",
  });
/** @param {import("node:crypto").KeyObject} key */
const exportPublic = (key) =>
  Buffer.from(String(key.export({ format: "jwk" }).x), "base64url");

/** @param {string | undefined} token @param {Buffer} salt @param {string} context */
function runKey(token, salt, context) {
  assert(token && token.length >= 20, "The Vercel token is required.");
  const seed = Buffer.from(hkdfSync("sha256", token, salt, context, 32));
  // The fixed start of every X25519 private key in this format.
  const prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
  return createPrivateKey({
    key: Buffer.concat([prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
}

/** @param {string | undefined} token @param {string} context */
export function publicSealKey(token, context) {
  const salt = randomBytes(lengths.salt);
  const key = createPublicKey(runKey(token, salt, context));
  return Buffer.concat([salt, exportPublic(key)]).toString("base64");
}

/** @param {Buffer} shared @param {Buffer} start @param {Buffer} recipient @param {string} context */
const fileKey = (shared, start, recipient, context) =>
  Buffer.from(
    hkdfSync("sha256", shared, Buffer.concat([start, recipient]), context, 32),
  );

/** @param {Buffer} data @param {string | undefined} sealKey @param {string} context */
export function seal(data, sealKey, context) {
  const bytes = Buffer.from(sealKey || "", "base64");
  assert.equal(bytes.length, 64, "The key for this build is missing.");
  const recipient = bytes.subarray(lengths.salt);
  const sender = generateKeyPairSync("x25519");
  const start = Buffer.concat([
    bytes.subarray(0, lengths.salt),
    exportPublic(sender.publicKey),
    randomBytes(lengths.nonce),
  ]);
  const shared = diffieHellman({
    privateKey: sender.privateKey,
    publicKey: importPublic(recipient),
  });
  const encrypt = createCipheriv(
    cipher,
    fileKey(shared, start, recipient, context),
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

/** @param {Buffer} sealed @param {string | undefined} token @param {string} context */
export function open(sealed, token, context) {
  assert(sealed.length > header + lengths.tag, "The sealed build is cut off.");
  const start = sealed.subarray(0, header);
  const privateKey = runKey(token, start.subarray(0, lengths.salt), context);
  const shared = diffieHellman({
    privateKey,
    publicKey: importPublic(
      start.subarray(lengths.salt, lengths.salt + lengths.sender),
    ),
  });
  const decrypt = createDecipheriv(
    cipher,
    fileKey(shared, start, exportPublic(createPublicKey(privateKey)), context),
    start.subarray(-lengths.nonce),
    { authTagLength: lengths.tag },
  );
  decrypt.setAAD(Buffer.from(context));
  decrypt.setAuthTag(sealed.subarray(-lengths.tag));
  try {
    return Buffer.concat([
      decrypt.update(sealed.subarray(header, -lengths.tag)),
      decrypt.final(),
    ]);
  } catch {
    throw Error(
      "The sealed build was changed, or belongs to another run or token.",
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

/** @param {string | undefined} mode @param {string} file */
async function main(mode, file) {
  const context = sealContext();
  if (mode === "key")
    return output("key", publicSealKey(process.env.VERCEL_TOKEN, context));
  // Unpacks nothing until the whole file is checked.
  const directory = await mkdtemp(join(tmpdir(), "lux-sealed-build-"));
  const archive = join(directory, "build.tar");
  try {
    if (mode === "seal") {
      execFileSync("tar", ["-cf", archive, ...files]);
      const sealed = seal(
        await readFile(archive),
        process.env.LUX_SEAL_KEY,
        context,
      );
      await writeFile(file, sealed);
      await output("sha256", digest(sealed));
    } else if (mode === "open") {
      const sealed = await readFile(file);
      assert.equal(
        digest(sealed),
        process.env.LUX_SEALED_SHA256,
        "This is not the file that the build job sealed.",
      );
      await writeFile(archive, open(sealed, process.env.VERCEL_TOKEN, context));
      execFileSync("tar", ["-xf", archive, ...files]);
    } else throw Error("Choose key, seal, or open.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv[2], resolve(process.argv[3] || "sealed-build.bin"));
