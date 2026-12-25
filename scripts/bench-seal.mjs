// Encrypts one file for the job that deploys it. The key comes from the Vercel
// token, which only jobs in the Production environment hold, and the commit and
// run are bound in, so a sealed build cannot be used for another release.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
const [mode, input, output] = process.argv.slice(2);
const { VERCEL_TOKEN, CANDIDATE, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
if (!VERCEL_TOKEN || VERCEL_TOKEN.length < 20) throw Error("The Vercel token is required.");
const context = `lux-deployable:${CANDIDATE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT}`;
const key = (salt) => Buffer.from(hkdfSync("sha256", VERCEL_TOKEN, salt, context, 32));
const started = performance.now();
if (mode === "seal") {
  const salt = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(salt), iv);
  cipher.setAAD(Buffer.from(context));
  const out = createWriteStream(output);
  out.write(Buffer.concat([salt, iv]));
  await pipeline(createReadStream(input), cipher, out, { end: false });
  out.end(cipher.getAuthTag());
  await new Promise((done, fail) => out.once("finish", done).once("error", fail));
} else {
  const { size } = await stat(input);
  const file = await open(input);
  const head = Buffer.alloc(44), tag = Buffer.alloc(16);
  await file.read(head, 0, 44, 0);
  await file.read(tag, 0, 16, size - 16);
  await file.close();
  const decipher = createDecipheriv("aes-256-gcm", key(head.subarray(0, 32)), head.subarray(32));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  try {
    await pipeline(createReadStream(input, { start: 44, end: size - 17 }), decipher, createWriteStream(output));
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
}
console.log(`SEAL ${mode} ${((await stat(output)).size / 1e6).toFixed(0)} MB in ${Math.round(performance.now() - started)} ms`);
