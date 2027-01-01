// Failures: a single lookup inspects the fleet, foreign instance/role labels
// bypass isolation, missing workers throw, engine errors look like absence,
// short IDs resolve incorrectly, or repeated reads return stale state.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  chmod,
  rm,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { Podman } from "../src/podman.ts";

test("Podman lookups inspect only the requested owned worker", async (t) => {
  await mkdir("test-results/podman-inspection", { recursive: true });
  const root = await mkdtemp(
    resolve("test-results/podman-inspection/fixture-"),
  );
  const records = join(root, "records.json");
  const calls = join(root, "calls.jsonl");
  const fixture = join(root, "fixture.mjs");
  const instance = "lux-local-0123456789abcdef";
  const worker = (id: string, labels: Record<string, string> = {}) => ({
    Id: id.repeat(64),
    Name: id,
    State: { Status: "running" },
    Config: {
      Labels: {
        lux_instance: instance,
        lux_role: "worker",
        lux_run: "run",
        lux_attempt: "attempt",
        ...labels,
      },
    },
  });
  const wanted = worker("a"),
    unrelated = worker("b"),
    foreign = worker("c", { lux_instance: "other" });
  await writeFile(records, JSON.stringify([wanted, unrelated, foreign]));
  await writeFile(calls, "");
  await writeFile(
    fixture,
    `
import fs from 'node:fs';
if (Object.keys(process.env).some(key => key.startsWith("LUX_QA_"))) throw Error("Publisher settings reached Podman");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.LUX_INSPECTION_CALLS, JSON.stringify(args)+'\\n');
if (process.env.LUX_INSPECTION_ERROR) process.exit(1);
let rows = JSON.parse(fs.readFileSync(process.env.LUX_INSPECTION_RECORDS, 'utf8'));
if (args[0] === 'ps') {
  for (let i=0;i<args.length;i++) if(args[i]==='--filter') {
    const filter=args[++i];
    if(filter.startsWith('label=')) { const [key,value]=filter.slice(6).split('='); rows=rows.filter(row=>row.Config.Labels[key]===value); }
    else if(filter.startsWith('id=')) rows=rows.filter(row=>row.Id.startsWith(filter.slice(3)));
    else throw Error('Unexpected filter');
  }
  console.log(rows.map(row=>row.Id).join('\\n'));
} else if(args[0]==='inspect') console.log(JSON.stringify(rows.filter(row=>args.slice(1).includes(row.Id))));
else if(args[0]==='rm') fs.writeFileSync(process.env.LUX_INSPECTION_RECORDS,JSON.stringify(rows.filter(row=>!args.includes(row.Id))));
else throw Error('Unexpected command');
`,
  );
  await writeFile(
    join(root, "podman"),
    '#!/bin/sh\nexec "$LUX_INSPECTION_NODE" "$LUX_INSPECTION_FIXTURE" "$@"\n',
  );
  await chmod(join(root, "podman"), 0o755);
  const environment = {
    PATH: `${root}:${process.env.PATH}`,
    LUX_RUNTIME: "local",
    LUX_LOCAL_INSTANCE: instance,
    LUX_PODMAN_CONNECTION: "",
    LUX_QA_GITHUB_TOKEN: "offline-publisher",
    LUX_INSPECTION_NODE: process.execPath,
    LUX_INSPECTION_FIXTURE: fixture,
    LUX_INSPECTION_RECORDS: records,
    LUX_INSPECTION_CALLS: calls,
    LUX_INSPECTION_ERROR: "",
  };
  const previous = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, environment);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true });
  });
  const host = new Podman();
  assert.equal((await host.get(wanted.Id.slice(0, 12)))?.id, wanted.Id);
  const invocations = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(
    invocations.find((args) => args[0] === "inspect"),
    ["inspect", wanted.Id],
  );
  assert.equal(await host.get("d".repeat(64)), null);
  assert.equal(await host.get(foreign.Id), null);
  assert.deepEqual(
    (await host.list()).map((row) => row.id),
    [wanted.Id, unrelated.Id],
  );
  wanted.State.Status = "exited";
  await writeFile(records, JSON.stringify([wanted, unrelated, foreign]));
  assert.equal((await host.get(wanted.Id))?.state, "stopped");
  await assert.rejects(() => host.get("bad-id"), /Invalid container ID/);
  const machine = (await host.get(wanted.Id))!;
  await assert.rejects(
    () => host.destroy(machine, "other-run", "attempt"),
    /ownership/,
  );
  await host.destroy(machine, "run", "attempt");
  assert.equal(await host.get(wanted.Id), null);
  process.env.LUX_INSPECTION_ERROR = "1";
  await assert.rejects(
    () => host.get(unrelated.Id),
    /Local container operation failed/,
  );
  await writeFile(
    "test-results/podman-inspection/receipt.json",
    JSON.stringify(
      {
        transport: "synthetic Podman CLI",
        inspectedPerLookup: 1,
        ownerIsolation: true,
        missingReturnsNull: true,
        engineErrorsPreserved: true,
        deletionVerified: true,
      },
      null,
      2,
    ) + "\n",
  );
});
