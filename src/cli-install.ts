import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, chmod, rm, mkdtemp, rename } from "node:fs/promises";
import { join } from "node:path";
import { CLI_IDS, CLI_RELEASES, type CliId } from "./cli-catalog.ts";

// Runs only inside the disposable provider workspace. No customer credentials
// are needed for installation; URLs and hashes come exclusively from this catalog.
export async function installClis(
  ids: CliId[],
  directory: string,
  architecture = process.arch === "arm64" ? "arm64" : "amd64",
) {
  assert(
    ids.length > 0 &&
      ids.length <= 3 &&
      new Set(ids).size === ids.length &&
      ids.every((id) => CLI_IDS.includes(id)),
  );
  assert(architecture === "amd64" || architecture === "arm64");
  const receipts = [];
  for (const id of ids) {
    const name = id.split("@")[0] as keyof typeof CLI_RELEASES;
    const release = CLI_RELEASES[name];
    const asset: { name: string; sha256: string } =
      release.assets[architecture];
    const tag = name === "jq" ? `jq-${release.version}` : `v${release.version}`;
    const url = `https://github.com/${release.repo}/releases/download/${tag}/${asset.name}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    assert(
      response.ok && response.body,
      `CLI download failed (${response.status}).`,
    );
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 64 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("CLI download exceeds 64 MiB.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      asset.sha256,
      "CLI checksum mismatch.",
    );
    await mkdir(directory, { recursive: true });
    const temporary = await mkdtemp(join(directory, ".install-"));
    try {
      const binary = join(temporary, name);
      if (name === "jq") await writeFile(binary, bytes);
      else {
        const archive = join(temporary, "release.tar.gz");
        await writeFile(archive, bytes);
        const member =
          name === "gh"
            ? `gh_${release.version}_linux_${architecture}/bin/gh`
            : "stripe";
        await promisify(execFile)(
          "tar",
          [
            "-xzf",
            archive,
            "-C",
            temporary,
            ...(name === "gh" ? ["--strip-components=2"] : []),
            member,
          ],
          { timeout: 10000, maxBuffer: 4096 },
        );
      }
      await chmod(binary, 0o755);
      const result = await promisify(execFile)(binary, ["--version"], {
        timeout: 5000,
        maxBuffer: 4096,
      });
      assert(
        result.stdout.includes(release.version),
        "Installed CLI version mismatch.",
      );
      await rename(binary, join(directory, name));
      receipts.push({
        id,
        sha256: asset.sha256,
        path: join(directory, name),
        version: result.stdout.trim(),
      });
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  return receipts;
}
