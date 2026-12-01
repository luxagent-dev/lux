// Failure: restore runs before dependencies/build setup and assumes test-results
// exists; legacy bootstrap or checked-image restoration mutates production.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  readFile,
  copyFile,
  readdir,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { imageInputs } from "../scripts/ci-images.mjs";

test("image restoration works in a fresh checkout before dependencies or reports exist", async () => {
  const inputs = await imageInputs("discord");
  for (const legacy of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "lux-restore-image-"));
    try {
      for (const file of [
        "Dockerfile.discord",
        "package.json",
        "bun.lock",
        ".dockerignore",
      ])
        await copyFile(file, join(root, file));
      const sha = "a".repeat(40),
        tree = "b".repeat(40);
      await writeFile(
        join(root, "release-selection.json"),
        JSON.stringify({
          owner: "456",
          sha,
          devSha: "c".repeat(40),
          integrationRunId: 123,
        }),
      );
      const image = {
        sha,
        tree,
        runId: "123",
        runAttempt: "1",
        kind: "discord",
        inputs,
        platform: "linux/amd64",
        image: "registry.fly.io/lux-test@sha256:" + "d".repeat(64),
      };
      const receipt = legacy
        ? {
            sha,
            tree,
            runId: 123,
            runAttempt: 1,
            archiveSha256: "e".repeat(64),
          }
        : image;
      const hook = join(root, "provider.mjs");
      await writeFile(
        hook,
        `
import{createRequire,syncBuiltinESMExports}from'node:module';
const require=createRequire(import.meta.url),c=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
c.execFileSync=(cmd,args)=>{
 if(cmd==='git')return args.includes('HEAD^{tree}')?'${tree}':'${sha}';
 if(cmd!=='gh')throw Error('Unexpected tool: '+cmd);
 if(args[0]==='api')return JSON.stringify(args[1].includes('/artifacts?')?{artifacts:[{name:'queue-${legacy ? "receipt" : "image-discord"}-${sha}',expired:false}]}:{conclusion:'success',event:'workflow_dispatch',head_branch:'main',head_repository:{full_name:'gholtzap/lux'},path:'.github/workflows/queue-integration.yml',run_attempt:1});
 if(args[0]!=='run'||args[1]!=='download')throw Error('Unexpected mutation');
 fs.writeFileSync(path.join(args[args.indexOf('--dir')+1],'${legacy ? "receipt.json" : "discord-image.json"}'),JSON.stringify(${JSON.stringify(receipt)}));return '';
};syncBuiltinESMExports();globalThis.fetch=()=>{throw Error('No production access during restore');};
`,
      );
      const output = join(root, "outputs");
      await promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/release-discord.mjs"), "restore"],
        {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_RUN_ID: "456",
            RELEASE_SHA: sha,
            FLY_APP: "lux-test",
            GITHUB_OUTPUT: output,
          },
          timeout: 10000,
        },
      );
      assert.equal(
        (await readFile(output, "utf8")).trim(),
        `checked-image=${!legacy}`,
      );
      assert.deepEqual(await readdir(join(root, "test-results")), []);
      if (!legacy)
        assert.deepEqual(
          JSON.parse(await readFile(join(root, "discord-image.json"), "utf8")),
          image,
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
