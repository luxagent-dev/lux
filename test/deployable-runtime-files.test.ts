// Failures: sparse Vercel output depends on an unavailable build workspace;
// referenced files change after validation; paths escape the artifact or copy secrets.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  copyFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import {
  materializeDeployableOutput,
  outputHash,
} from "../scripts/ci-vercel-build.mjs";

test("a sparse provider build carries its exact runtime files into the archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-runtime-files-"));
  const output = join(root, ".vercel/output");
  const config = join(output, "functions/app.func/.vc-config.json");
  try {
    await mkdir(join(root, ".next/server"), { recursive: true });
    await mkdir(join(root, "migrations"));
    await mkdir(join(root, ".next/node_modules/package"), { recursive: true });
    await writeFile(
      join(root, ".next/node_modules/package/index.js"),
      "module.exports = 'runtime package';",
    );
    await mkdir(join(output, "functions/app.func"), { recursive: true });
    await writeFile(join(root, ".next/server/app.js"), "compiled application");
    await writeFile(join(root, "migrations/001.sql"), "SELECT 1");
    await writeFile(join(root, ".env.example"), "documentation-only template");
    await writeFile(
      config,
      JSON.stringify({
        runtime: "nodejs24.x",
        filePathMap: {
          "app.js": ".next/server/app.js",
          "migrations/001.sql": "migrations/001.sql",
          "node_modules/package": ".next/node_modules/package",
          ".env.example": ".env.example",
        },
      }),
    );
    await assert.rejects(outputHash(output), /outside the deployable output/);
    await materializeDeployableOutput(output);
    const before = await outputHash(output);
    await rm(join(root, ".next"), { recursive: true });
    await rm(join(root, "migrations"), { recursive: true });
    assert.equal(await outputHash(output), before);
    await materializeDeployableOutput(output);
    assert.equal(await outputHash(output), before);
    const map = JSON.parse(await readFile(config, "utf8")).filePathMap;
    assert.equal(map[".env.example"], undefined);
    assert.equal(map["node_modules/package"], undefined);
    assert.equal(
      await readFile(join(root, map["app.js"]), "utf8"),
      "compiled application",
    );
    assert.equal(
      await readFile(join(root, map["node_modules/package/index.js"]), "utf8"),
      "module.exports = 'runtime package';",
    );
    // The provider assembles mapped files, rather than recursively copying a
    // directory-valued alias. Exercise the resulting Node dependency lookup.
    const assembled = join(root, "assembled");
    for (const [target, source] of Object.entries(map)) {
      const destination = join(assembled, target);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(root, String(source)), destination);
    }
    assert.equal(
      createRequire(join(assembled, "handler.cjs"))("package"),
      "runtime package",
    );
    await writeFile(join(root, map["app.js"]), "changed application");
    assert.notEqual(await outputHash(output), before);
    for (const path of ["../outside", ".env.production.local", "nested/.env"]) {
      await writeFile(
        config,
        JSON.stringify({ filePathMap: { "app.js": path } }),
      );
      await assert.rejects(materializeDeployableOutput(output));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
