import { updateDiscordImage } from "./discord-image.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { checkedSourceSha } from "./checked-source.mjs";

// Redeploy the existing service with its own account and durable state. Never
// provision a second bot or copy production credentials into artifacts.
const app = process.env.FLY_APP;
const token = process.env.FLY_API_TOKEN;
assert(app && token, "Fly production access is required.");
async function fly(path, body) {
  const response = await fetch(
    `https://api.machines.dev/v1/apps/${app}${path}`,
    {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(55000),
    },
  );
  assert(response.ok, `Fly request failed (${response.status}).`);
  return response.json();
}
async function service() {
  const machines = (await fly("/machines")).filter(
    (m) =>
      m.state !== "destroyed" && m.config.metadata?.lux_service === "discord",
  );
  assert.equal(machines.length, 1, "Expected one existing Discord service.");
  assert.equal(
    machines[0].config.mounts?.length,
    1,
    "Expected durable bot state.",
  );
  return machines[0];
}
const preparing = process.argv[2] === "prepare";
const prepared = process.argv.includes("--prepared-image");
const before = await service();
let checked;
try {
  checked = JSON.parse(await readFile("discord-image.json", "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (checked?.inputs) {
  assert.equal(checked.kind, "discord");
  assert.equal(checked.sha, checkedSourceSha());
  assert.equal(checked.runId, process.env.QUEUE_INTEGRATION_RUN_ID);
  if (preparing) {
    await writeFile(
      "discord-image.json",
      JSON.stringify(
        { ...checked, machineId: before.id, mounts: before.config.mounts },
        null,
        2,
      ) + "\n",
    );
    process.exit(0);
  }
  assert(prepared, "Use the checked-image deployment path.");
  await updateDiscordImage(fly, before, checked, {
    sha: checkedSourceSha(),
    app,
  });
} else {
  const config = (await fly(`/machines/${before.id}`)).config;
  const result = spawnSync(
    process.execPath,
    [
      "scripts/discord-deploy.ts",
      ...(preparing
        ? ["--prepare-only"]
        : prepared
          ? ["--prepared-image"]
          : []),
    ],
    {
      stdio: "inherit",
      env: { ...process.env, ...config.env },
      timeout: 15 * 60 * 1000,
    },
  );
  assert.equal(result.status, 0, "Discord deployment did not complete.");
  if (preparing) process.exit(0);
}
const after = await service();
assert.equal(after.id, before.id);
assert.equal(after.state, "started");
assert.deepEqual(after.config.mounts, before.config.mounts);
const file = "src/discord-components.ts";
const expected = createHash("sha256")
  .update(await readFile(file))
  .digest("hex");
const code = `
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {renderDiscord,hasDiscordReceipt} from '/app/src/discord-components.ts';
const agent={id:'00000000-0000-4000-8000-000000000001',name:'Dailyο',target:'https://trainrot.vercel.app/',task:'Find reproducible bugs that affect users.',maxMinutes:1440,maxCostCents:100,revision:'012345abcdef'};
const payload=renderDiscord({text:'',card:{kind:'chat-preview',agent,messageId:'123456789012345678'}},'https://luxagent.dev','release-check');
const value=JSON.stringify(payload);
assert.match(value,/Start run/);assert.match(value,/24 hours/);
assert.match(value,/Projected cost limit/);assert.match(value,/Lux stops the run at this cost[.] Late usage can add more[.]/);
assert.doesNotMatch(value,/'Help'|Estimated cost|Page 1 of 1|Select a record/);
assert(hasDiscordReceipt(payload,'release-check'));
console.log(JSON.stringify({sha256:createHash('sha256').update(readFileSync('/app/src/discord-components.ts')).digest('hex'),payload}));
`;
const execution = await fly(`/machines/${after.id}/exec`, {
  command: ["node", "--input-type=module", "-e", code],
  timeout: 15,
});
assert.equal(execution.exit_code, 0, "Production card check failed.");
const observed = JSON.parse(execution.stdout.trim());
assert.equal(
  observed.sha256,
  expected,
  "Production source differs from this release.",
);
await writeFile(
  "discord-release-receipt.json",
  JSON.stringify(
    {
      commit: checkedSourceSha(),
      machineId: after.id,
      image: after.config.image,
      state: after.state,
      sourceSha256: expected,
      sameMachine: true,
      sameVolume: true,
      cardVerified: true,
      payload: observed.payload,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  "Verified the approval card in the existing production Discord service.",
);
