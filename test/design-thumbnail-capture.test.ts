// The real thumbnail command must bound captures, keep every screen/device/theme,
// reuse a complete collection, and preserve its manifest after a capture fails.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  symlink,
  writeFile,
  readFile,
  rm,
  readdir,
} from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("thumbnail generation bounds parallel captures and publishes only a complete collection", async () => {
  const limit = Math.min(8, availableParallelism());
  const root = await mkdtemp(join(tmpdir(), "lux-thumbnail-command-"));
  try {
    for (const directory of ["app", "src", "web", "node_modules"])
      await symlink(resolve(directory), join(root, directory), "dir");
    await mkdir(join(root, "public"));
    for (const entry of ["model-providers", "integrations", "logo.png"])
      await symlink(resolve("public", entry), join(root, "public", entry));
    const hook = join(root, "browser.mjs");
    await writeFile(
      hook,
      `import {chromium} from 'playwright';import{writeFile}from'node:fs/promises';
      let active=0,peak=0,closed=0,started=0,shots=0;
      chromium.launch=async()=>({newContext:async options=>{
        active++;started++;peak=Math.max(peak,active);let url;
        return {route:async()=>{},newPage:async()=>({on:()=>{},clock:{setFixedTime:async()=>{}},
          goto:async target=>{url=target;await new Promise(r=>setTimeout(r,15));},
          waitForFunction:async()=>{},locator:()=>({count:async()=>0}),
          screenshot:async({path})=>{if(process.env.FAIL_CAPTURE&&++shots===1)throw Error('Deliberate capture failure');await writeFile(path,JSON.stringify({options,url:new URL(url).pathname+new URL(url).search}));}
        }),close:async()=>{active--;closed++;}};
      },close:async()=>{await writeFile('browser-receipt.json',JSON.stringify({active,peak,closed,started}));}});`,
    );
    const run = (extra = {}) =>
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/design-thumbnails.ts")],
        {
          cwd: root,
          env: { ...process.env, ...extra },
          timeout: 20000,
        },
      );
    await run();
    const browser = JSON.parse(
      await readFile(join(root, "browser-receipt.json"), "utf8"),
    );
    assert.equal(browser.peak, limit);
    assert.equal(browser.active, 0);
    assert.equal(browser.closed, browser.started);
    const manifestPath = join(root, "public/design-thumbnails/manifest.json");
    const manifestText = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(manifestText);
    assert.equal(browser.started, manifest.entries.length);
    for (const entry of manifest.entries) {
      const image = JSON.parse(
        await readFile(
          join(root, "public/design-thumbnails", manifest.revision, entry.file),
          "utf8",
        ),
      );
      assert.equal(image.options.colorScheme, entry.mode);
      assert(image.url.includes(entry.screen));
    }
    await rm(join(root, "browser-receipt.json"));
    const cached = await run();
    assert.match(cached.stdout, /Design thumbnails are current/);
    await assert.rejects(readFile(join(root, "browser-receipt.json")));
    assert.equal(await readFile(manifestPath, "utf8"), manifestText);
    // Change a fixture input while retaining the complete published collection.
    // A failed replacement must preserve its previous images and manifest.
    await rm(join(root, "public/logo.png"));
    await writeFile(
      join(root, "public/logo.png"),
      Buffer.concat([
        await readFile(resolve("public/logo.png")),
        Buffer.from("changed fixture"),
      ]),
    );
    await assert.rejects(
      run({ FAIL_CAPTURE: "1" }),
      /Deliberate capture failure/,
    );
    const failed = JSON.parse(
      await readFile(join(root, "browser-receipt.json"), "utf8"),
    );
    assert.equal(failed.active, 0);
    assert.equal(failed.closed, failed.started);
    assert(failed.started <= limit);
    assert.equal(
      (await readdir(join(root, "public/design-thumbnails", manifest.revision)))
        .length,
      manifest.entries.length,
    );
    assert.equal(await readFile(manifestPath, "utf8"), manifestText);
    assert.deepEqual(await readdir(join(root, ".cache")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
