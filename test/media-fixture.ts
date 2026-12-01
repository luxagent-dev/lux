import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import manifest from "./fixtures/ui-media/manifest.json" with { type: "json" };
// These are fixed UI inputs, not recording/encoding test results. The real
// repair-workspace path still records and transcodes its own captured video.
export async function copyMediaFixture(
  name: keyof typeof manifest.fixtures,
  destination: string,
) {
  const bytes = await readFile(
    new URL(`./fixtures/ui-media/${name}`, import.meta.url),
  );
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    manifest.fixtures[name].sha256,
    "UI fixture media changed without regeneration.",
  );
  await writeFile(destination, bytes);
}
