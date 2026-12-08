// Release configuration must use the checked canonical deployment and current
// lease. A missing setting, stale owner, or failed Discord call cannot finish it.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "yaml";

test("the release configures HTTP Discord after promotion with installed dependencies", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-release.yml", "utf8"),
  );
  const steps = jobs.deploy.steps;
  const configure = steps.findIndex((step: any) =>
    step.run?.includes("scripts/release-discord.mjs"),
  );
  const promote = steps.findIndex(
    (step: any) => step.name === "Promote the selected production build",
  );
  assert(configure > promote);
  const dependencies = steps.find(
    (step: any) => step.name === "Install the checked service dependencies",
  );
  assert.equal(dependencies.if, "steps.recover.outputs.completed != 'true'");
});

test("Discord setup records only successful configuration for the current checked release", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-discord-release-"));
  const sha = "a".repeat(40),
    mainSha = "b".repeat(40),
    tree = "c".repeat(40);
  const application = "900000000000000001",
    guild = "222222222222222222";
  const receipt: any = {
    sha,
    mainSha,
    tree,
    queueOwner: "123",
    checkRunId: 10,
    promoted: true,
    canonicalVerified: true,
    canonicalURL: "https://luxagent.dev",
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
    await mkdir(join(root, ".vercel"));
    await mkdir(join(root, "scripts"));
    await symlink(
      resolve("scripts/discord-setup.ts"),
      join(root, "scripts/discord-setup.ts"),
    );
    await writeFile(
      join(root, ".vercel/.env.production.local"),
      `DISCORD_BOT_TOKEN=offline-bot\nDISCORD_APPLICATION_ID=${application}\nDISCORD_GUILD_ID=${guild}\nAPP_ORIGIN=https://luxagent.dev\n`,
    );
    const hook = join(root, "transport.mjs");
    await writeFile(
      hook,
      `import assert from 'node:assert/strict';import{appendFileSync}from'node:fs';
      globalThis.fetch=async(input,options={})=>{const u=new URL(input),p=u.pathname;
      if(u.origin==='https://api.github.com'){
        if(p.endsWith('/git/ref/heads/lux-queue-state'))return Response.json({object:{sha:'state'}});
        if(p.endsWith('/contents/state.json'))return Response.json({content:Buffer.from(JSON.stringify({version:1,entries:[],release:{owner:process.env.STALE_OWNER?'other':'123',integrationRunId:10,sha:'${sha}',mainSha:'${mainSha}',tree:'${tree}'}})).toString('base64')});
        if(p.includes('/git/commits/'))return Response.json({tree:{sha:'${tree}'}});
        if(p.endsWith('/git/ref/heads/main'))return Response.json({object:{sha:'${mainSha}'}});
        if(p.includes('/compare/'))return Response.json({status:'identical'});
        throw Error(p);
      }
      assert.equal(u.origin,'https://discord.com');assert.equal(options.headers.authorization,'Bot offline-bot');
      appendFileSync('calls.jsonl',JSON.stringify({path:p,method:options.method,body:JSON.parse(options.body)})+'\\n');
      return Response.json({}, {status:process.env.DISCORD_FAIL?'503':200});};`,
    );
    const run = (extra = {}) =>
      promisify(execFile)(
        process.execPath,
        [resolve("scripts/release-discord.mjs")],
        {
          cwd: root,
          timeout: 10000,
          env: {
            ...process.env,
            NODE_OPTIONS: `--import ${hook}`,
            GH_TOKEN: "offline-read",
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_REPOSITORY: "gholtzap/lux",
            GITHUB_REF: "refs/heads/main",
            QUEUE_RELEASE: "true",
            GITHUB_RUN_ID: "123",
            RELEASE_SHA: sha,
            RELEASE_MAIN_SHA: mainSha,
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
    const calls = (await readFile(join(root, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.map((call) => [call.method, call.path]),
      [
        ["PATCH", "/api/v10/applications/@me"],
        ["PUT", `/api/v10/applications/${application}/commands`],
        [
          "PUT",
          `/api/v10/applications/${application}/guilds/${guild}/commands`,
        ],
      ],
    );
    assert.equal(
      calls[0].body.interactions_endpoint_url,
      "https://luxagent.dev/api/integrations/discord/interactions",
    );
    assert.equal(calls[1].body[0].name, "lux");
    assert.deepEqual(calls[2].body, []);
    const saved = JSON.parse(
      await readFile(join(root, "release-receipt.json"), "utf8"),
    );
    assert.equal(saved.discord.configured, true);
    assert.equal(saved.discord.applicationId, application);
    await mkdir("test-results/discord-release-setup", { recursive: true });
    await writeFile(
      "test-results/discord-release-setup/receipt.json",
      JSON.stringify(
        { passed: true, transport: "offline Discord", calls, receipt: saved },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
