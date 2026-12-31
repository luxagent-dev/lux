import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { GithubQueue } from "./queue-github.mjs";
import { queuedReleaseGate } from "./release-guard.mjs";
import {
  restoreDeployableBuild,
  verifyDeployableOutput,
  verifyProductionEnvironment,
} from "./ci-vercel-build.mjs";
import { migrateStagedDeployment } from "./release-migrate.mjs";
import { checkRestoreWindow } from "./restore-window.mjs";
import { repository } from "../src/repository.ts";

const mode = process.argv[2];
assert(["prepare", "promote"].includes(mode), "Choose prepare or promote.");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, repository);
const sha = process.env.RELEASE_SHA;
assert.match(sha, /^[a-f0-9]{40}$/);
assert.equal(
  process.env.QUEUE_RELEASE,
  "true",
  "Only queued production releases are supported.",
);
const mainSha = process.env.RELEASE_MAIN_SHA;
assert.match(mainSha, /^[a-f0-9]{40}$/);
const queueCloud = new GithubQueue({ readToken: process.env.GH_TOKEN });
assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
const checkRunId = Number(process.env.QUEUE_INTEGRATION_RUN_ID);
assert(Number.isSafeInteger(checkRunId) && checkRunId > 0);
const run = (command, args, input) =>
  execFileSync(command, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 20 * 60 * 1000,
  }).trim();
assert.equal(run("git", ["rev-parse", "HEAD"]), sha);
const current = (productionMainSha) =>
  queuedReleaseGate(queueCloud, {
    sha,
    mainSha,
    owner: process.env.GITHUB_RUN_ID,
    productionMainSha,
  });
const selection = await current();
for (const key of ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"])
  assert(process.env[key], `Missing ${key}.`);
const saveReceipt = () =>
  writeFile("release-receipt.json", JSON.stringify(receipt, null, 2) + "\n");
let receipt;
if (mode === "prepare") {
  await current();
  const buildArtifact = await restoreDeployableBuild({
    sha,
    tree: selection.tree,
    runId: String(checkRunId),
    nodeMajor: Number(process.versions.node.split(".")[0]),
    projectId: process.env.VERCEL_PROJECT_ID,
    orgId: process.env.VERCEL_ORG_ID,
  });
  run("vercel", ["pull", "--yes", "--environment=production"]);
  await verifyProductionEnvironment(buildArtifact);
  await verifyDeployableOutput(buildArtifact);
  await current();
  const publishStartedAt = Date.now();
  const output = run("vercel", [
    "deploy",
    "--prebuilt",
    "--archive=tgz",
    "--prod",
    "--skip-domain",
    "--yes",
    "--meta",
    `luxSourceSha=${sha}`,
    "--meta",
    `luxMainSha=${mainSha}`,
    "--meta",
    "luxExecution=openai_hosted",
    "--meta",
    `luxOutputSha=${buildArtifact.outputSha256}`,
  ]);
  const url = output
    .split(/\s+/)
    .findLast((value) => /^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/.test(value));
  assert(url, "No deployment URL was returned.");
  receipt = {
    sha,
    execution: "openai_hosted",
    url,
    checkRunId,
    promoted: false,
    canonicalVerified: false,
    mainSha,
    queueOwner: process.env.GITHUB_RUN_ID,
    tree: selection.tree,
    buildArtifact,
    publishSeconds: (Date.now() - publishStartedAt) / 1000,
  };
} else {
  receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  assert.equal(receipt.sha, sha);
  assert.equal(receipt.checkRunId, checkRunId);
  assert.equal(receipt.mainSha, mainSha);
  assert.equal(receipt.queueOwner, process.env.GITHUB_RUN_ID);
  assert.equal(receipt.execution, "openai_hosted");
  assert(
    receipt.buildArtifact?.outputSha256,
    "The deployable build receipt is required.",
  );
}
const { url } = receipt;
await saveReceipt();
// The CLI summary omits metadata. Check the full deployment before promotion.
const vercelRequest = async (path, method = "GET") => {
  const response = await fetch(
    `https://api.vercel.com${path}?teamId=${encodeURIComponent(process.env.VERCEL_ORG_ID)}`,
    {
      method,
      headers: { authorization: `Bearer ${process.env.VERCEL_TOKEN}` },
      signal: AbortSignal.timeout(30000),
    },
  );
  assert(response.ok, `Deployment verification failed (${response.status}).`);
  const body = await response.text();
  return body ? JSON.parse(body) : null;
};
const detail = await vercelRequest(`/v13/deployments/${new URL(url).hostname}`);
assert.equal(detail.readyState, "READY");
assert.equal(detail.projectId, process.env.VERCEL_PROJECT_ID);
assert.equal(detail.meta.luxSourceSha, sha);
assert.equal(detail.meta.luxExecution, "openai_hosted");
assert.equal(detail.meta.luxMainSha, mainSha);
assert.equal(detail.meta.luxOutputSha, receipt.buildArtifact.outputSha256);
Object.assign(receipt, { deploymentId: detail.id });
await saveReceipt();
if (mode === "prepare") {
  console.log("Checked production build saved. No traffic was moved.");
  process.exit(0);
}
const active = await vercelRequest("/v4/aliases/luxagent.dev");
const production = await vercelRequest(
  `/v13/deployments/${active.deploymentId}`,
);
const productionMainSha =
  production.meta.luxMainSha ||
  production.meta.luxSourceSha ||
  production.meta.githubCommitSha;
assert.match(
  productionMainSha,
  /^[a-f0-9]{40}$/,
  "The current production source is unavailable.",
);
receipt.restoreWindow = await checkRestoreWindow();
await saveReceipt();
await current(productionMainSha);
receipt.migration = await migrateStagedDeployment(url, sha);
await saveReceipt();
await current(productionMainSha);
await vercelRequest(
  `/v10/projects/${encodeURIComponent(process.env.VERCEL_PROJECT_ID)}/promote/${encodeURIComponent(detail.id)}`,
  "POST",
);
Object.assign(receipt, {
  deploymentId: detail.id,
  promoted: true,
  promotedAt: new Date().toISOString(),
});
await saveReceipt();
let alias;
const expiresAt = Date.now() + 60000;
do {
  await current();
  alias = await vercelRequest("/v4/aliases/luxagent.dev");
  assert.equal(alias.alias, "luxagent.dev");
  assert.equal(alias.projectId, process.env.VERCEL_PROJECT_ID);
  if (alias.deploymentId === detail.id) break;
  await setTimeout(2000);
} while (Date.now() < expiresAt);
assert.equal(
  alias.deploymentId,
  detail.id,
  "The canonical domain does not serve this deployment.",
);
await current();
// Give the account pages only the time the required checks already take.
const checksDone = new AbortController();
const warmPage = async (path) => {
  const signal = AbortSignal.any([
    checksDone.signal,
    AbortSignal.timeout(3000),
  ]);
  let status = "release-unconfirmed";
  let stale = false;
  try {
    // Retry a stale response once immediately and once at the Discord retry interval.
    for (const delay of [0, 0, 2000]) {
      if (delay) await setTimeout(delay, undefined, { signal, ref: false });
      signal.throwIfAborted();
      const start = performance.now();
      const page = await fetch(`https://luxagent.dev${path}`, {
        credentials: "omit",
        redirect: "manual",
        signal,
      });
      const ttfb = Math.round(performance.now() - start);
      // Next inserts the build ID on the opening html tag (see ci-vercel-build.mjs).
      let prefix = "";
      if (page.body) {
        for await (const chunk of page.body) {
          prefix += Buffer.from(chunk.subarray(0, 1024)).toString();
          if (/<html[^>]*>/.test(prefix) || prefix.length >= 1024) break;
        }
      }
      if (prefix.includes(`<html data-dpl-id="${sha.slice(0, 32)}"`)) {
        console.log(`${path} status=${page.status} ttfb=${ttfb}ms`);
        return;
      }
      stale = true;
    }
  } catch {
    if (!stale)
      status = checksDone.signal.aborted
        ? "cancelled"
        : signal.aborted
          ? "timeout"
          : "failed";
  }
  console.log(`${path} status=${status} ttfb=unavailable`);
};
void warmPage("/sign-in");
void warmPage("/sign-up");
const response = await fetch("https://luxagent.dev", {
  signal: AbortSignal.timeout(30000),
});
assert.equal(response.status, 200);
// The HTTP Discord handler ships in this same checked Vercel deployment. An
// unsigned ping must reach its configured signature verifier without doing work.
const discordURL = "https://luxagent.dev/api/integrations/discord/interactions";
// Promoting + old edge response -> keep waiting within the alias deadline.
// Promoting + exact handler rejection -> canonical verification may finish.
// The unsigned ping cannot start work; a stale owner cannot continue polling.
let discordResponse, discordBody;
do {
  await current();
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) break;
  discordResponse = await fetch(discordURL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: 1 }),
    redirect: "error",
    signal: AbortSignal.timeout(Math.min(30000, remaining)),
  });
  discordBody = await discordResponse.json().catch(() => null);
  if (
    discordResponse.status === 401 &&
    discordBody?.error === "Discord request is invalid."
  )
    break;
  const wait = Math.min(2000, expiresAt - Date.now());
  if (wait > 0) await setTimeout(wait);
} while (Date.now() < expiresAt);
assert.equal(
  discordResponse?.status,
  401,
  "Discord signature verification is unavailable.",
);
assert.equal(discordBody?.error, "Discord request is invalid.");
Object.assign(receipt, {
  discord: {
    transport: "http",
    commit: sha,
    deploymentId: detail.id,
    url: discordURL,
    status: discordResponse.status,
    unsignedRejected: true,
  },
  canonicalURL: "https://luxagent.dev",
  canonicalProjectId: alias.projectId,
  canonicalDeploymentId: alias.deploymentId,
  canonicalVerified: true,
  canonicalStatus: response.status,
});
await saveReceipt();
checksDone.abort();
console.log(
  JSON.stringify({
    sha,
    execution: "openai_hosted",
    deploymentId: detail.id,
    canonicalURL: "https://luxagent.dev",
  }),
);
