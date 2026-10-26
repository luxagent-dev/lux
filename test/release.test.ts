import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Check the complete release process without cloud writes or real credentials.
test("release promotes the checked project through its API without a user lookup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-release-check-"));
  const sha = "a".repeat(40);
  const digest = "sha256:" + "b".repeat(64);
  const image = `registry.fly.io/lux-test@${digest}`;
  const event = join(directory, "event.json");
  const hook = join(directory, "transport.mjs");
  await writeFile(
    event,
    JSON.stringify({
      workflow_run: {
        name: "Check",
        conclusion: "success",
        event: "push",
        head_branch: "main",
        head_repository: { full_name: "gholtzap/lux" },
        head_sha: sha,
        id: 123,
      },
    }),
  );
  await writeFile(
    hook,
    `
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const require=createRequire(import.meta.url);
const child=require('node:child_process');
const fs=require('node:fs/promises');
const originalRead=fs.readFile;
fs.readFile=async(path,...args)=>path==='/tmp/lux-release-digest'?${JSON.stringify(digest)}:originalRead(path,...args);
let promoted=false;
child.execFileSync=(command,args)=>{
  if(command==='git') return ${JSON.stringify(sha)};
  if(command==='gh') return ${JSON.stringify(sha)};
  if(command==='podman') return '';
  assert.equal(command,'vercel');
  assert.equal(args[0],'deploy');
  assert(!args.includes('--scope'),'Deploy must not trigger the CLI user lookup');
  assert(args.includes('FLY_IMAGE='+${JSON.stringify(image)}));
  return 'https://lux-test.vercel.app';
};
syncBuiltinESMExports();
globalThis.fetch=async(input,options={})=>{
  const url=new URL(input);
  if(url.origin==='https://luxagent.dev') { assert(promoted); return new Response('ok'); }
  assert.equal(url.origin,'https://api.vercel.com');
  assert.equal(url.searchParams.get('teamId'),'team_test');
  assert.equal(options.headers.authorization,'Bearer local-test');
  if(url.pathname==='/v13/deployments/lux-test.vercel.app') return Response.json({id:'dpl_test',readyState:'READY',meta:{luxSourceSha:${JSON.stringify(sha)},luxWorkerImage:${JSON.stringify(image)}}});
  if(url.pathname==='/v10/projects/prj_test/promote/dpl_test') { assert.equal(options.method,'POST'); promoted=true; return new Response(null,{status:201}); }
  assert.equal(url.pathname,'/v4/aliases/luxagent.dev');
  assert(promoted);
  return Response.json({alias:'luxagent.dev',projectId:'prj_test',deploymentId:'dpl_test'});
};
`,
  );
  try {
    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        hook,
        fileURLToPath(new URL("../scripts/release.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_PATH: event,
          GITHUB_REPOSITORY: "gholtzap/lux",
          RELEASE_SHA: sha,
          FLY_APP: "lux-test",
          FLY_API_TOKEN: "local-test",
          VERCEL_TOKEN: "local-test",
          VERCEL_ORG_ID: "team_test",
          VERCEL_PROJECT_ID: "prj_test",
        },
        timeout: 15000,
      },
    );
    const receipt = JSON.parse(
      await readFile(join(directory, "release-receipt.json"), "utf8"),
    );
    assert.equal(receipt.sha, sha);
    assert.equal(receipt.image, image);
    assert.equal(receipt.promoted, true);
    assert.equal(receipt.canonicalVerified, true);
    await mkdir("test-results/release", { recursive: true });
    await writeFile(
      "test-results/release/offline-receipt.json",
      JSON.stringify(
        {
          mode: "offline release process with simulated cloud transport",
          ...receipt,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
