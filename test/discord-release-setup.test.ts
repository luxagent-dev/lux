// A stale release cannot reconfigure production. A failed runtime operation
// never yields a configured receipt, and credentials never enter CLI arguments.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "yaml";

test("the release configures HTTP Discord after promotion through the deployed application", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-release.yml", "utf8"),
  );
  const steps = jobs.deploy.steps;
  const configure = steps.findIndex((step: any) =>
    step.run?.includes("scripts/release-discord.mjs"),
  );
  assert(
    configure >
      steps.findIndex(
        (step: any) => step.name === "Promote the selected production build",
      ),
  );
  assert.equal(
    steps[configure].if,
    "steps.recover.outputs.completed != 'true'",
  );
  assert(!steps[configure].run.includes("env pull"));
});

test("Discord setup records only successful configuration for the current checked release", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-discord-release-"));
  const sha = "a".repeat(40),
    mainSha = "b".repeat(40),
    tree = "c".repeat(40);
  const application = "900000000000000001";
  const receipt = {
    sha,
    mainSha,
    tree,
    queueOwner: "123",
    checkRunId: 10,
    promoted: true,
    canonicalVerified: true,
    canonicalURL: "https://luxagent.dev",
    url: "https://lux-fixture.vercel.app",
    canonicalDeploymentId: "deployment",
    deploymentId: "deployment",
    discord: {
      transport: "http",
      commit: sha,
      deploymentId: "deployment",
      status: 401,
      unsignedRejected: true,
    },
  };
  try {
    await mkdir(join(root, "test-results"));
    const hook = join(root, "transport.mjs");
    await writeFile(
      hook,
      `import assert from 'node:assert/strict';import{appendFileSync}from'node:fs';
      import{createRequire,syncBuiltinESMExports}from'node:module';
      createRequire(import.meta.url)('node:child_process').execFileSync=(command,args)=>{
        assert.equal(command,'vercel');assert.equal(args[0],'curl');assert.equal(args[1],'/api/release/discord');
        assert(!args.some(a=>a.includes('fixture.identity.signature')));
        appendFileSync('calls.jsonl',JSON.stringify({path:args[1]})+'\\n');
        if(process.env.DISCORD_FAIL)throw Error('Discord configuration failed');
        return JSON.stringify({passed:true,configured:true,applicationId:'${application}',url:'https://luxagent.dev/api/integrations/discord/interactions',sha:'${sha}',runId:'123',runAttempt:'1'});
      };syncBuiltinESMExports();
      globalThis.fetch=async(input)=>{const u=new URL(input),p=u.pathname;
      if(u.origin==='https://fixture.actions.githubusercontent.com'){
        assert.equal(u.searchParams.get('audience'),'https://luxagent.dev/release-discord/${sha}');
        return Response.json({value:'fixture.identity.signature'});
      }
      assert.equal(u.origin,'https://api.github.com');
      if(p.endsWith('/git/ref/heads/lux-queue-state'))return Response.json({object:{sha:'state'}});
      if(p.endsWith('/contents/state.json'))return Response.json({content:Buffer.from(JSON.stringify({version:1,entries:[],release:{owner:process.env.STALE_OWNER?'other':'123',integrationRunId:10,sha:'${sha}',mainSha:'${mainSha}',tree:'${tree}'}})).toString('base64')});
      if(p.includes('/git/commits/'))return Response.json({tree:{sha:'${tree}'}});
      if(p.endsWith('/git/ref/heads/main'))return Response.json({object:{sha:'${mainSha}'}});
      if(p.includes('/compare/'))return Response.json({status:'identical'});
      throw Error(p);};`,
    );
    const run = (extra = {}) =>
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/release-discord.mjs")],
        {
          cwd: root,
          timeout: 10000,
          env: {
            ...process.env,
            GH_TOKEN: "offline-read",
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            QUEUE_RELEASE: "true",
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "1",
            RELEASE_SHA: sha,
            RELEASE_MAIN_SHA: mainSha,
            ACTIONS_ID_TOKEN_REQUEST_URL:
              "https://fixture.actions.githubusercontent.com/id",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "offline-request",
            ...extra,
          },
        },
      );
    const reset = async () => {
      await writeFile(
        join(root, "release-receipt.json"),
        JSON.stringify(receipt),
      );
      await writeFile(join(root, "calls.jsonl"), "");
    };
    await reset();
    await assert.rejects(run({ STALE_OWNER: "1" }));
    assert.equal(await readFile(join(root, "calls.jsonl"), "utf8"), "");
    await reset();
    await assert.rejects(run({ DISCORD_FAIL: "1" }));
    assert.equal(
      JSON.parse(await readFile(join(root, "release-receipt.json"), "utf8"))
        .discord.configured,
      undefined,
    );
    await reset();
    await run();
    assert.deepEqual(
      (await readFile(join(root, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [{ path: "/api/release/discord" }],
    );
    const saved = JSON.parse(
      await readFile(join(root, "release-receipt.json"), "utf8"),
    );
    assert.equal(saved.discord.configured, true);
    assert.equal(saved.discord.applicationId, application);
    await mkdir("test-results/discord-release-setup", { recursive: true });
    await writeFile(
      "test-results/discord-release-setup/receipt.json",
      JSON.stringify(
        { passed: true, transport: "offline Vercel", receipt: saved },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
