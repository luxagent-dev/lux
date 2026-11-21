// Failures: acceptance collides with an existing canonical project; a rejected
// first write leaves a permanent lease; an unknown or paid run is marked clean.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { closeAuditedRelease } from "../scripts/queue-reconcile.mjs";

const sha = "a".repeat(40),
  mainSha = "b".repeat(40),
  tree = "c".repeat(40);
const release = {
  sha,
  mainSha,
  tree,
  canonicalVerified: true,
  canonicalURL: "https://luxagent.dev",
  url: "https://lux-checked-gholtzaps-projects.vercel.app",
  owner: "12345",
  integrationRunId: 1,
};
const run = promisify(execFile);

for (const rejected of [false, true])
  test(`real acceptance ${rejected ? "proves an empty rejected setup clean" : "isolates setup from an existing canonical project"}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-acceptance-setup-"));
    const domain = new URL("../src/domain.ts", import.meta.url).href;
    await writeFile(join(dir, "release-receipt.json"), JSON.stringify(release));
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import {prepareProject,projectSchema} from ${JSON.stringify(domain)};
      import timers from 'node:timers/promises';
      import {syncBuiltinESMExports} from 'node:module';
      import {writeFileSync} from 'node:fs';
      timers.setTimeout=async()=>{};syncBuiltinESMExports();
      const calls=[], projects=[{id:'existing',name:'Existing project',origin:'https://luxagent.dev'}], tests=[];
      const save=()=>writeFileSync('calls.json',JSON.stringify({calls,projects}));
      globalThis.fetch=async(url,init={})=>{
        const path=new URL(url).pathname.replace('/api/v1',''), method=init.method||'GET';
        const body=init.body?JSON.parse(init.body):undefined;
        calls.push({path,method,body});save();
        const send=(body,status=200)=>Response.json(body,{status});
        if(path==='/account/openai-key')return send({configured:true,validated:true});
        if(path==='/tests'&&method==='GET')return send(tests);
        if(path==='/tests'&&method==='POST'){
          if(${rejected})return send({error:'Setup rejected.'},409);
          try{const project={id:'release-project',...prepareProject(projectSchema.parse(body.project),projects)};
            projects.push(project);const test={id:'test',name:body.name,project,project_id:project.id};tests.push(test);save();return send(test,201);
          }catch(error){return send({error:error.message},error.status||500);}
        }
        if(path==='/agents'&&method==='POST')return send({error:'Fixture stops before paid work.'},409);
        if(path==='/agents'&&method==='GET')return send([]);
        if(path==='/tests/test/cleanup')return send({cleanupComplete:true,runs:[]});
        if(path==='/projects/release-project'&&method==='DELETE'){projects.splice(projects.findIndex(p=>p.id==='release-project'),1);save();return send({deleted:true});}
        throw Error('Unexpected acceptance operation '+method+' '+path);
      };
    `,
    );
    try {
      await assert.rejects(
        run(
          process.execPath,
          [
            "--import",
            join(dir, "transport.mjs"),
            new URL("../scripts/release-acceptance.mjs", import.meta.url)
              .pathname,
          ],
          {
            cwd: dir,
            timeout: 10000,
            env: {
              ...process.env,
              RELEASE_SHA: sha,
              LUX_RELEASE_API_TOKEN: "lux_synthetic_test_only",
              LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS: "100",
            },
          },
        ),
      );
      const journal = JSON.parse(
        await readFile(join(dir, "calls.json"), "utf8"),
      );
      const receipt = JSON.parse(
        await readFile(join(dir, "release-acceptance.json"), "utf8"),
      );
      assert.equal(receipt.cleanupComplete, true);
      assert.equal(receipt.recordsRemoved, true);
      assert.equal(journal.projects.length, 1);
      assert.equal(journal.projects[0].id, "existing");
      assert(!journal.calls.some((c: any) => c.path.includes("/runs")));
      if (rejected) {
        assert.equal(receipt.testNotCreated, true);
        assert.equal(receipt.estimatedMicros, 0);
        assert.equal(receipt.chargeStable, true);
      } else {
        const created = journal.calls.find(
          (c: any) => c.path === "/tests" && c.method === "POST",
        );
        assert.equal(created.body.project.origin, release.url);
        const agent = journal.calls.find(
          (c: any) => c.path === "/agents" && c.method === "POST",
        );
        assert.deepEqual(agent.body.additionalOrigins, [release.canonicalURL]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

for (const mode of ["rejected", "paid", "unknown", "foreign"])
  test(`real recovery audit handles ${mode} setup evidence`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-empty-release-audit-"));
    const acceptance: any = {
      sha,
      passed: false,
      error: "Acceptance POST /tests failed (409).",
    };
    if (mode === "paid") acceptance.runId = "paid-run";
    if (mode === "unknown") acceptance.error = "Network response was lost.";
    if (mode === "foreign") acceptance.sha = "d".repeat(40);
    const saved = { ...release, acceptance };
    const client = new URL("../scripts/queue-github.mjs", import.meta.url).href;
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import{GithubQueue}from ${JSON.stringify(client)};
      import timers from'node:timers/promises';import{syncBuiltinESMExports}from'node:module';
      timers.setTimeout=async()=>{};syncBuiltinESMExports();
      GithubQueue.prototype.load=async()=>({release:${JSON.stringify(saved)}});
      GithubQueue.prototype.api=async()=>({status:'completed',run_attempt:1});
      globalThis.fetch=async(url,init={})=>{
        if(init.method&&init.method!=='GET')throw Error('Audit attempted a write');
        const path=new URL(url).pathname;
        if(path==='/v4/aliases/luxagent.dev')return Response.json({projectId:'project',deploymentId:'deployment'});
        if(path==='/v13/deployments/deployment')return Response.json({id:'deployment',projectId:'project',readyState:'READY',meta:{luxSourceSha:${JSON.stringify(sha)},luxMainSha:${JSON.stringify(mainSha)}}});
        if(path==='/api/v1/tests'||path==='/api/v1/agents')return Response.json([]);
        if(path==='/api/v1/projects')return Response.json([{id:'existing',name:'Existing project',origin:'https://luxagent.dev'}]);
        if(path==='/v1/apps/lux-test/machines')return Response.json([{config:{metadata:{lux_service:'discord'}}}]);
        throw Error('Unexpected audit operation '+path);
      };
    `,
    );
    try {
      const promise = run(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/release-audit.mjs", import.meta.url).pathname,
        ],
        {
          cwd: dir,
          timeout: 10000,
          env: {
            ...process.env,
            GITHUB_RUN_ID: "audit",
            FLY_APP: "lux-test",
            FLY_API_TOKEN: "fake",
            VERCEL_TOKEN: "fake",
            VERCEL_ORG_ID: "team",
            VERCEL_PROJECT_ID: "project",
            LUX_RELEASE_API_TOKEN: "lux_synthetic_test_only",
          },
        },
      );
      if (mode === "rejected") {
        await promise;
        const audit = JSON.parse(
          await readFile(join(dir, "release-cleanup-audit.json"), "utf8"),
        );
        assert.equal(audit.setupRejected, true);
        assert.equal(audit.cleanupComplete, true);
        assert.equal(audit.passed, false);
        assert.deepEqual(audit.runs, []);
        assert.deepEqual(audit.costs, []);
      } else {
        await assert.rejects(promise);
        await assert.rejects(
          readFile(join(dir, "release-cleanup-audit.json")),
          { code: "ENOENT" },
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test("audited empty cleanup cannot close a lease with uncertain paid work", async () => {
  const current: any = {
    ...release,
    acceptance: { sha, passed: false, error: "Network response was lost." },
  };
  const state: any = { release: current };
  const audit: any = {
    ...release,
    auditRunId: "audit",
    passed: false,
    cleanupComplete: true,
    usageStable: true,
    setupRejected: true,
    runs: [],
    costs: [],
    completedAt: new Date().toISOString(),
  };
  let closed = false;
  const queue = {
    finishRelease: async () => {
      closed = true;
    },
    abandonRelease: async () => {},
  };
  await assert.rejects(
    closeAuditedRelease(
      { api: async () => ({ status: "completed" }) },
      queue,
      state,
      audit,
      "audit",
    ),
  );
  assert.equal(closed, false);
});
