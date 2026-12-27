import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import sharp from "sharp";
export async function compare(name: string) {
  const dev = "test-results/pair-" + name + "-dev";
  const head = "test-results/pair-" + name + "-head";
  for (const version of ["dev", "head"])
    execFileSync(process.execPath, [`test/compare-${name}-${version}.ts`], {
      stdio: "inherit",
    });
  const files = async (folder: string) =>
    (await readdir(folder, { recursive: true }))
      .filter((file) => file.endsWith(".png") && !file.startsWith("page"))
      .sort();
  const list = await files(dev);
  assert(list.length);
  assert.deepEqual(
    (await files(head)).filter(
      (f) => !["appearing.png", "opening.png"].includes(f),
    ),
    list,
  );
  for (const file of list) {
    const key = name + "/" + file;
    const [a, b] = await Promise.all(
      [dev, head].map((folder) => readFile(folder + "/" + file)),
    );
    const [x, y] = await Promise.all(
      [a!, b!].map((data) =>
        sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      ),
    );
    const same =
      x!.info.width === y!.info.width &&
      x!.info.height === y!.info.height &&
      x!.data.equals(y!.data);
    console.log(
      "PAIR",
      key,
      same,
      x!.info.width,
      x!.info.height,
      y!.info.width,
      y!.info.height,
    );
    if (!same)
      for (const [which, data] of [
        ["dev", a!],
        ["head", b!],
      ] as const) {
        const encoded = data.toString("base64");
        for (let i = 0; i < encoded.length; i += 3000)
          console.log("PIX", key, which, i, encoded.slice(i, i + 3000));
      }
  }
}
