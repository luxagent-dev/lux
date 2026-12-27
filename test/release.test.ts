import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { deployableBuildFixture } from "./deployable-build-fixture.ts";
import { ciStore } from "./ci-store-fixture.ts";

// Failure cases: a legacy release bypasses queue ownership; a promotion rebuilds;
// denied access, a changed worker/source, or another owner moves traffic.
// Run the real scripts with simulated cloud transport and no cloud credentials.
test("release checks access, prepares the tested image, then promotes the saved build", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-release-check-"));
  const sha = "a".repeat(40);
  const digest = "sha256:" + "b".repeat(64);
  const event = join(directory, "event.json");
  const hook = join(directory, "transport.mjs");
  const { stash, receipt: build } = await deployableBuildFixture(directory, {
    sha,
    tree: "tree",
    runId: "123",
    projectId: "prj_test",
    orgId: "team_test",
  });
  const deployable = async (corrupt = false) => {
    const archive = await readFile(join(stash, "vercel-build.tgz"));
    return ciStore(directory, {
      [`123/queue-deployable-${sha}`]: {
        "vercel-build.json": await readFile(
          join(stash, "vercel-build.json"),
          "utf8",
        ),
        "vercel-build.tgz": corrupt
          ? Buffer.concat([archive, Buffer.from("changed")])
          : archive,
      },
    });
  };
  const corruptStore = await deployable(true);
  const env = {
    ...process.env,
    LUX_CI_STORE: await deployable(),
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_PATH: event,
    GITHUB_REPOSITORY: "luxagent-dev/lux",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    QUEUE_RELEASE: "true",
    QUEUE_INTEGRATION_RUN_ID: "123",
    RELEASE_MAIN_SHA: sha,
    GH_TOKEN: "read-only",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    RELEASE_SHA: sha,
    LUX_WORKER_IMAGE_TAG: "tested-worker",
    VERCEL_TOKEN: "local-test",
    VERCEL_ORG_ID: "team_test",
    VERCEL_PROJECT_ID: "prj_test",
    LUX_RELEASE_API_TOKEN: "lux_local_test",
    LUX_RELEASE_PAYMENT_METHOD: "customer_key",
    LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS: "25",
    ACTIONS_ID_TOKEN_REQUEST_URL:
      "https://token.actions.githubusercontent.com/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "local-request-token",
  };
  await writeFile(event, "{}");
  await writeFile(
    hook,
    `
import assert from 'node:assert/strict';
import {createRequire,syncBuiltinESMExports} from 'node:module';
const require=createRequire(import.meta.url), child=require('node:child_process'), fs=require('node:fs');
const realExec=child.execFileSync;
let promoted=false,aliasConfirmed=false;
const pages=[];
if(process.env.PAGE_TIMEOUT){
  const timeout=AbortSignal.timeout;
  AbortSignal.timeout=ms=>timeout(ms===3000?1:ms);
}
child.execFileSync=(command,args)=>{
  if(command==='git') return ${JSON.stringify(sha)};
  if(command==='tar') return realExec(command,args);
  if(command==='gh') {
    if(args[0]==='api') return JSON.stringify({id:123,run_attempt:1,conclusion:'success',event:'workflow_dispatch',head_branch:'main',path:'.github/workflows/queue-integration.yml'});
    throw Error('Unexpected gh '+args.join(' '));
  }
  if(command===process.execPath) {
    assert(args.some(a=>a.endsWith('scripts/migrate.ts')));
    if(process.env.FAIL_MIGRATION)throw Error('Deliberate migration failure');
    return '';
  }
  if(command==='podman') {
    assert.notEqual(args[0],'build','Never rebuild the tested worker');
    if(args[0]==='image')return (process.env.IMAGE_PREFIX ?? 'sha256:')+ 'c'.repeat(64);
    if(args[0]==='push')fs.writeFileSync(args[args.indexOf('--digestfile')+1],${JSON.stringify(digest)});
    return '';
  }
  if(args[0]!=='curl')assert.notEqual(process.env.RELEASE_TEST_MODE,'promote','Promotion must not build or deploy');
  assert.equal(command,'vercel');
  if(args[0]==='pull') {
    fs.writeFileSync('.vercel/.env.production.local','NEXT_PUBLIC_TEST='+(process.env.CHANGED_PUBLIC_ENV?'different':'production'));
    return '';
  }
  if(args[0]==='curl') {
    if(process.env.FAIL_MIGRATION)throw Error('Deliberate migration failure');
    return JSON.stringify({passed:true,sha:${JSON.stringify(sha)},schemaVersion:38,runId:'123',runAttempt:'1',storage:{passed:!process.env.FAIL_STORAGE}});
  }
  assert.equal(args[0],'deploy');assert(args.includes('--prebuilt'));assert(args.includes('--archive=tgz'));assert(!args.includes('--scope'));
  assert(args.includes('luxExecution=openai_hosted'));
   return 'https://lux-test.vercel.app';
};syncBuiltinESMExports();
globalThis.fetch=async(input,options={})=>{
  const url=new URL(input);
  if(url.origin==='https://token.actions.githubusercontent.com')return Response.json({value:'header.payload.signature'});
  if(url.origin==='https://api.github.com'){
    const p=url.pathname;
    assert.equal(options.headers.authorization,'Bearer read-only');
    if(p.endsWith('/git/ref/heads/lux-queue-state'))return Response.json({object:{sha:'state'}});
    if(p.endsWith('/contents/state.json'))return Response.json({content:Buffer.from(JSON.stringify({version:1,entries:[],release:{owner:'123',sha:'${sha}',mainSha:'${sha}',tree:'tree'}})).toString('base64')});
    if(p.includes('/git/commits/'))return Response.json({tree:{sha:'tree'}});
    if(p.endsWith('/git/ref/heads/main'))return Response.json({object:{sha:'${sha}'}});
    if(p.includes('/compare/'))return Response.json({status:'identical'});
    throw Error(p);
  }
  if(process.env.DENY_ACCESS)return new Response('',{status:403});
  if(url.origin==='https://luxagent.dev') {
    if(url.pathname==='/api/v1/account/openai-key')return Response.json({configured:true,validated:true,managed:false});
    if(['/sign-in','/sign-up'].includes(url.pathname)){
      pages.push(url.pathname);
      assert(aliasConfirmed);
      assert.equal(options.method ?? 'GET','GET');
      assert.equal(options.credentials,'omit');
      assert.equal(new Headers(options.headers).has('cookie'),false);
      if(process.env.PAGE_FAILURES || process.env.PAGE_TIMEOUT){
        if(process.env.PAGE_FAILURES && url.pathname==='/sign-in')throw Error('Connection failed');
        return new Promise((_,reject)=>{
          const timer=setTimeout(()=>reject(Error('Still waiting')),10000);
          options.signal.addEventListener('abort',()=>{
            clearTimeout(timer);
            reject(options.signal.reason);
          });
        });
      }
      const attempt=pages.filter(path=>path===url.pathname).length;
      const old=process.env.OLD_EDGE && (attempt===1 || process.env.OLD_EDGE==='always');
      const id=old?'b'.repeat(32):'${sha.slice(0, 32)}';
      if(process.env.OLD_EDGE)console.log(url.pathname+' served '+id);
      return new Response('<!doctype html><html data-dpl-id="'+id+'"><body>ok</body></html>');
    }
    if(url.pathname==='/' && promoted)assert.deepEqual(pages.sort(),['/sign-in','/sign-up']);
    if(url.pathname==='/' && process.env.PAGE_TIMEOUT)await new Promise(resolve=>setTimeout(resolve,25));
    if(url.pathname==='/' && process.env.OLD_EDGE)await new Promise(resolve=>setTimeout(resolve,50));
    assert(promoted);if(url.pathname==='/api/integrations/discord/interactions')return Response.json({error:'Discord request is invalid.'},{status:401});return new Response('ok');
  }
  assert.equal(url.origin,'https://api.vercel.com');assert.equal(url.searchParams.get('teamId'),'team_test');
  assert.equal(options.headers.authorization,'Bearer local-test');
  if(url.pathname==='/v9/projects/prj_test')return Response.json({id:'prj_test',accountId:'team_test'});
  if(url.pathname.startsWith('/v13/deployments/'))return Response.json({id:'dpl_test',readyState:'READY',projectId:'prj_test',meta:{luxSourceSha:${JSON.stringify(sha)},luxMainSha:${JSON.stringify(sha)},luxExecution:"openai_hosted",luxOutputSha:${JSON.stringify(build.outputSha256)}}});
  if(url.pathname==='/v10/projects/prj_test/promote/dpl_test'){assert.equal(options.method,'POST');promoted=true;return new Response(null,{status:201});}
  assert.equal(url.pathname,'/v4/aliases/luxagent.dev');
  aliasConfirmed=promoted;
  return Response.json({alias:'luxagent.dev',projectId:'prj_test',deploymentId:promoted?'dpl_test':'dpl_old'});
};`,
  );
  const run = (script: string, mode?: string, overrides = {}) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        hook,
        fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)),
        ...(mode ? [mode] : []),
      ],
      {
        cwd: directory,
        env: { ...env, RELEASE_TEST_MODE: mode, ...overrides },
        timeout: 15000,
      },
    );
  try {
    await assert.rejects(
      run("release-preflight.mjs", undefined, { DENY_ACCESS: "1" }),
    );
    await run("release-preflight.mjs");
    await mkdir(join(directory, "test-results"));
    await writeFile(
      join(directory, "test-results/checked-worker.json"),
      JSON.stringify({ sha, image: "sha256:" + "c".repeat(64) }),
    );
    await assert.rejects(
      run("release.mjs", "prepare", { QUEUE_RELEASE: "false" }),
      /Only queued production releases/,
    );
    await assert.rejects(
      run("release.mjs", "prepare", { LUX_CI_STORE: corruptStore }),
    );
    await assert.rejects(
      run("release.mjs", "prepare", { CHANGED_PUBLIC_ENV: "1" }),
    );
    await run("release.mjs", "prepare");
    const prepared = JSON.parse(
      await readFile(join(directory, "release-receipt.json"), "utf8"),
    );
    assert.equal(prepared.promoted, false);
    assert.equal(prepared.execution, "openai_hosted");
    assert.equal(prepared.buildArtifact.outputSha256, build.outputSha256);
    await assert.rejects(
      run("release.mjs", "promote", { FAIL_MIGRATION: "1" }),
    );
    await assert.rejects(run("release.mjs", "promote", { FAIL_STORAGE: "1" }));
    const promotionStartedAt = Date.now();
    const success = await run("release.mjs", "promote");
    for (const path of ["/sign-in", "/sign-up"])
      assert.match(
        success.stdout,
        new RegExp(`^${path} status=200 ttfb=[0-9]+ms$`, "m"),
      );
    const switched = await run("release.mjs", "promote", { OLD_EDGE: "first" });
    const stale = await run("release.mjs", "promote", { OLD_EDGE: "always" });
    for (const path of ["/sign-in", "/sign-up"]) {
      assert(switched.stdout.includes(`${path} served ${sha.slice(0, 32)}`));
      assert.match(
        switched.stdout,
        new RegExp(`^${path} status=200 ttfb=[0-9]+ms$`, "m"),
      );
      assert.match(
        stale.stdout,
        new RegExp(`^${path} status=release-unconfirmed `, "m"),
      );
      assert.doesNotMatch(stale.stdout, new RegExp(`^${path} status=200`, "m"));
    }
    const timedOut = await run("release.mjs", "promote", { PAGE_TIMEOUT: "1" });
    for (const path of ["/sign-in", "/sign-up"])
      assert.match(
        timedOut.stdout,
        new RegExp(`^${path} status=timeout ttfb=unavailable$`, "m"),
      );
    const degraded = await run("release.mjs", "promote", {
      PAGE_FAILURES: "1",
    });
    assert.match(
      degraded.stdout,
      /^\/sign-in status=failed ttfb=unavailable$/m,
    );
    assert.match(
      degraded.stdout,
      /^\/sign-up status=cancelled ttfb=unavailable$/m,
    );
    const receipt = JSON.parse(
      await readFile(join(directory, "release-receipt.json"), "utf8"),
    );
    assert(Date.parse(receipt.promotedAt) >= promotionStartedAt);
    assert(Date.parse(receipt.promotedAt) <= Date.now());
    assert.equal(receipt.execution, "openai_hosted");
    assert.equal(receipt.canonicalVerified, true);
    assert.equal(receipt.migration.passed, true);
    assert.equal(receipt.migration.storage.passed, true);
    assert.equal(receipt.migration.sha, sha);
    assert.equal(receipt.checkRunId, 123);
    await writeFile(
      join(directory, "release-receipt.json"),
      JSON.stringify({ ...prepared, sha: "d".repeat(40) }),
    );
    await assert.rejects(run("release.mjs", "promote"));
    await mkdir("test-results/release", { recursive: true });
    await writeFile(
      "test-results/release/offline-receipt.json",
      JSON.stringify(
        { mode: "simulated cloud transport", ...receipt },
        null,
        2,
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
