import { spawn } from "node:child_process";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";

// A complete archive is published atomically. The two independent build
// artifacts can compress on separate cores without exposing partial outputs.
/** @param {string} file @param {string[]} entries @param {{cwd?:string, exclude?:string[]}} options */
export async function createArchive(
  file,
  entries,
  { cwd = process.cwd(), exclude = [] } = {},
) {
  const output = resolve(cwd, file);
  const partial = `${output}.partial-${randomBytes(6).toString("hex")}`;
  try {
    await new Promise((done, fail) => {
      const child = spawn(
        "tar",
        [
          "--dereference",
          ...exclude.map((path) => `--exclude=${path}`),
          "--use-compress-program=gzip -1",
          "-cf",
          partial,
          ...entries,
        ],
        { cwd, stdio: ["ignore", "ignore", "pipe"] },
      );
      let error = "";
      child.stderr.on("data", (chunk) => {
        error = (error + chunk).slice(-8192);
      });
      child.once("error", fail);
      child.once("exit", (code, signal) =>
        code === 0
          ? done()
          : fail(Error(`Archive ${file} failed (${signal || code}): ${error}`)),
      );
    });
    await rename(partial, output);
  } finally {
    await rm(partial, { force: true });
  }
}
