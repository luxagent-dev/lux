// Failure cases: a newer main cancels a valid release; a stale owner moves
// traffic; source trees differ; an older release replaces newer production.
import { test } from "node:test";
import assert from "node:assert/strict";
import { queuedReleaseGate } from "../scripts/release-guard.mjs";
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { deployableBuildFixture } from "./deployable-build-fixture.ts";
import { ciStore } from "./ci-store-fixture.ts";

test("the production release command uses the selected artifact after main advances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lux-pinned-release-"));
  const sha = "a".repeat(40),
    mainSha = "b".repeat(40),
    newMain = "c".repeat(40),
    production = "d".repeat(40),
    tree = "e".repeat(40),
    digest = "sha256:" + "f".repeat(64);
  const hook = join(dir, "transport.mjs");
  const { stash, receipt: build } = await deployableBuildFixture(dir, {
    sha,
    tree,
    runId: "10",
    projectId: "project",
    orgId: "team",
  });
  const store = await ciStore(dir, {
    [`10/queue-deployable-${sha}`]: {
      "vercel-build.json": await readFile(join(stash, "vercel-build.json")),
      "vercel-build.tgz": await readFile(join(stash, "vercel-build.tgz")),
    },
  });
  await writeFile(join(dir, "event.json"), "{}");
  await mkdir(join(dir, "test-results"));
  await writeFile(
    join(dir, "test-results/checked-worker.json"),
    JSON.stringify({ sha, image: "1".repeat(64) }),
  );
  await writeFile(
    hook,
    `
import assert from 'node:assert/strict';import{createRequire,syncBuiltinESMExports}from'node:module';
const require=createRequire(import.meta.url),fs=require('node:fs');let promoted=false,discordAttempts=0;
if(process.env.DISCORD_STATUS||process.env.DISCORD_WRONG_BODY){let elapsed=0;const now=Date.now;Date.now=()=>now()+(elapsed+=10000);}
const realExec=require('node:child_process').execFileSync;
require('node:child_process').execFileSync=(cmd,args)=>{
if(cmd==='git')return '${sha}';
if(cmd==='tar')return realExec(cmd,args);
if(cmd==='gh'){
 if(args[0]==='api')return JSON.stringify({run_attempt:1,conclusion:'success',event:'workflow_dispatch',head_branch:'main',path:'.github/workflows/queue-integration.yml'});
 throw Error('Unexpected gh '+args.join(' '));
}
if(cmd===process.execPath)return '';
if(cmd==='podman'){if(args[0]==='image')return '1'.repeat(64);if(args[0]==='push')fs.writeFileSync(args[args.indexOf('--digestfile')+1],'${digest}');return '';}
assert.equal(cmd,'vercel');assert(!args.includes('--token'));
if(args[0]==='pull'){fs.writeFileSync('.vercel/.env.production.local','NEXT_PUBLIC_TEST=production');return '';}
if(args[0]==='curl')return JSON.stringify({passed:true,storage:{passed:true},sha:'${sha}',schemaVersion:38,runId:'123',runAttempt:'1'});
return 'https://lux-pinned.vercel.app';};syncBuiltinESMExports();
globalThis.fetch=async(input,options={})=>{const u=new URL(input),p=u.pathname;
if(u.origin==='https://token.actions.githubusercontent.com')return Response.json({value:'header.payload.signature'});
if(u.origin==='https://api.github.com'){
assert.equal(options.headers.authorization,'Bearer read-only');
if(p.endsWith('/git/ref/heads/lux-queue-state'))return Response.json({object:{sha:'state'}});
if(p.endsWith('/contents/state.json'))return Response.json({content:Buffer.from(JSON.stringify({version:1,entries:[],release:{owner:'123',sha:'${sha}',mainSha:'${mainSha}',tree:'${tree}'}})).toString('base64')});
if(p.includes('/git/commits/'))return Response.json({tree:{sha:'${tree}'}});
if(p.endsWith('/git/ref/heads/main'))return Response.json({object:{sha:'${newMain}'}});
if(p.includes('/compare/'))return Response.json({status:process.env.STALE_PRODUCTION&&p.includes('${production}')?'behind':'ahead'});
throw Error(p);}
if(u.origin==='https://luxagent.dev'){assert(promoted);if(p==='/api/integrations/discord/interactions'){assert.equal(options.method,'POST');assert.equal(options.body,'{"type":1}');assert.equal(options.redirect,'error');return Response.json({error:process.env.DISCORD_WRONG_BODY||++discordAttempts===1?'Sign in to continue.':'Discord request is invalid.'},{status:Number(process.env.DISCORD_STATUS||401)});}return new Response('ok');}
assert.equal(u.origin,'https://api.vercel.com');
if(p==='/v4/aliases/luxagent.dev')return Response.json({alias:'luxagent.dev',projectId:'project',deploymentId:promoted?'selected':'old'});
if(p==='/v13/deployments/old')return Response.json({meta:{luxMainSha:'${production}'}});
if(p.startsWith('/v13/deployments/'))return Response.json({id:'selected',projectId:'project',readyState:'READY',meta:{luxSourceSha:'${sha}',luxMainSha:'${mainSha}',luxExecution:'openai_hosted',luxOutputSha:'${build.outputSha256}'}});
if(p==='/v10/projects/project/promote/selected'){promoted=true;fs.writeFileSync('promoted','yes');return new Response(null,{status:201});}
throw Error(p);};`,
  );
  const run = (mode: string, extra = {}) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        hook,
        fileURLToPath(new URL("../scripts/release.mjs", import.meta.url)),
        mode,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          LUX_CI_STORE: store,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/main",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          QUEUE_RELEASE: "true",
          QUEUE_INTEGRATION_RUN_ID: "10",
          RELEASE_SHA: sha,
          RELEASE_MAIN_SHA: mainSha,
          GH_TOKEN: "read-only",
          VERCEL_TOKEN: "test",
          VERCEL_ORG_ID: "team",
          VERCEL_PROJECT_ID: "project",
          ACTIONS_ID_TOKEN_REQUEST_URL:
            "https://token.actions.githubusercontent.com/token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "local-request-token",
          ...extra,
        },
        timeout: 15000,
      },
    );
  try {
    await run("prepare");
    await assert.rejects(run("promote", { GITHUB_RUN_ID: "old" }));
    await assert.rejects(run("promote", { STALE_PRODUCTION: "1" }));
    await assert.rejects(readFile(join(dir, "promoted")));
    await assert.rejects(run("promote", { DISCORD_STATUS: "404" }));
    await assert.rejects(run("promote", { DISCORD_WRONG_BODY: "1" }));
    await run("promote");
    const receipt = JSON.parse(
      await readFile(join(dir, "release-receipt.json"), "utf8"),
    );
    assert.equal(receipt.sha, sha);
    assert.equal(receipt.mainSha, mainSha);
    assert.equal(receipt.tree, tree);
    assert(receipt.canonicalVerified);
    assert.deepEqual(receipt.discord, {
      transport: "http",
      commit: sha,
      deploymentId: "selected",
      url: "https://luxagent.dev/api/integrations/discord/interactions",
      status: 401,
      unsignedRejected: true,
    });
    await mkdir("test-results/queue", { recursive: true });
    await writeFile(
      "test-results/queue/pinned-release.json",
      JSON.stringify(
        { passed: true, mainAdvancedTo: newMain, ...receipt },
        null,
        2,
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pinned release survives new main commits and rejects stale production or ownership", async () => {
  for (const failure of [
    "none",
    "owner",
    "tree",
    "older-production",
    "missing-main",
  ]) {
    const selected = {
      sha: "candidate",
      mainSha: "merged",
      tree: "tree",
      owner: "job",
    };
    const cloud = {
      load: async () => ({ release: selected }),
      main: async () => "newer-main",
      tree: async (sha: string) =>
        failure === "tree" && sha === "merged" ? "different" : "tree",
      api: async (path: string) => ({
        status:
          path.includes("production") && failure === "older-production"
            ? "behind"
            : failure === "missing-main"
              ? "diverged"
              : "ahead",
      }),
    };
    const request = {
      sha: "candidate",
      mainSha: "merged",
      owner: failure === "owner" ? "old-job" : "job",
      productionMainSha: "production",
    };
    if (failure === "none")
      assert.equal((await queuedReleaseGate(cloud, request)).sha, "candidate");
    else await assert.rejects(queuedReleaseGate(cloud, request));
  }
});
