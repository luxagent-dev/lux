// Failures: image preparation changes production, a rebuild replaces the checked
// image, or a receipt for another source, machine, volume or registry is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("Discord prepares an immutable image without changing the service and deploys it once", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-discord-image-"));
  const hook = join(root, "transport.mjs");
  await writeFile(
    hook,
    `
import {createRequire,syncBuiltinESMExports} from 'node:module';
const require=createRequire(import.meta.url), child=require('node:child_process'), fs=require('node:fs');
const machine={id:'existing',instance_id:'instance',state:'started',config:{metadata:{lux_service:'discord'},mounts:[{volume:'volume',path:'/data'}]}};
const log=(value)=>fs.appendFileSync('calls.jsonl',JSON.stringify(value)+'\\n');
child.execFileSync=(cmd,args)=>{if(cmd!=='git')throw Error(cmd);return 'a'.repeat(40);};
child.spawnSync=(cmd,args)=>{if(cmd!=='podman')throw Error(cmd);log({cmd,args});if(args[0]==='push')fs.writeFileSync(args[args.indexOf('--digestfile')+1],'sha256:'+'b'.repeat(64));return {status:0,stdout:'',stderr:''};};
syncBuiltinESMExports();
globalThis.fetch=async(input,options={})=>{
 const u=new URL(input),p=u.pathname;log({method:options.method||'GET',path:p});
 if(p.endsWith('/volumes')) return Response.json([{id:'volume',name:'lux_discord',region:'iad',attached_machine_id:'existing'}]);
 if(p.endsWith('/machines')) return Response.json([machine]);
 return Response.json(machine);
};`,
  );
  const env = {
    ...process.env,
    GITHUB_SHA: "a".repeat(40),
    FLY_APP: "lux-test",
    FLY_API_TOKEN: "synthetic",
    DISCORD_BOT_TOKEN: "synthetic-bot-token-for-testing",
    DISCORD_APPLICATION_ID: "123456789012345678",
    DISCORD_GUILD_ID: "123456789012345678",
    DISCORD_CHANNEL_ID: "123456789012345678",
    DISCORD_USER_ID: "123456789012345678",
    DISCORD_LUX_API_TOKEN: "lux_" + "a".repeat(43),
    DISCORD_LUX_ORIGIN: "https://luxagent.dev",
  };
  const run = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["--import", hook, resolve("scripts/discord-deploy.ts"), ...args],
      { cwd: root, env, timeout: 10000 },
    );
  const calls = async () =>
    (await readFile(join(root, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  try {
    await run("--prepare-only");
    const prepared = JSON.parse(
      await readFile(join(root, "discord-image.json"), "utf8"),
    );
    assert.equal(prepared.sha, "a".repeat(40));
    assert.equal(prepared.machineId, "existing");
    assert(
      (await calls()).some(
        (call) => call.cmd === "podman" && call.args[0] === "build",
      ),
    );
    assert(!(await calls()).some((call) => call.method === "POST"));
    assert.doesNotMatch(JSON.stringify(prepared), /synthetic|BOT_TOKEN/);
    await writeFile(join(root, "calls.jsonl"), "");
    await run("--prepared-image");
    assert(!(await calls()).some((call) => call.cmd === "podman"));
    assert((await calls()).some((call) => call.method === "POST"));
    for (const invalid of [
      { sha: "c".repeat(40) },
      { machineId: "other" },
      { mounts: [{ volume: "other", path: "/data" }] },
      { image: "registry.fly.io/other@sha256:" + "b".repeat(64) },
    ]) {
      await writeFile(join(root, "calls.jsonl"), "");
      await writeFile(
        join(root, "discord-image.json"),
        JSON.stringify({ ...prepared, ...invalid }),
      );
      await assert.rejects(run("--prepared-image"));
      assert(
        !(await calls()).some(
          (call) => call.method === "POST" || call.cmd === "podman",
        ),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
