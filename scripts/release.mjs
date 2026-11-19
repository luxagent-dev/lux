import { releasePaymentMethod } from "./release-payment.mjs";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { GithubQueue } from "./queue-github.mjs";
import { queuedReleaseGate } from "./release-guard.mjs";

const mode = process.argv[2];
assert(["prepare", "promote"].includes(mode), "Choose prepare or promote.");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, "gholtzap/lux");
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
const sha = process.env.RELEASE_SHA;
assert.match(sha, /^[a-f0-9]{40}$/);
const queued = process.env.QUEUE_RELEASE === "true";
const mainSha = queued ? process.env.RELEASE_MAIN_SHA : sha;
assert.match(mainSha, /^[a-f0-9]{40}$/);
const queueCloud = queued
  ? new GithubQueue({ readToken: process.env.GH_TOKEN })
  : null;
let checkRunId;
if (queued) {
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  checkRunId = Number(process.env.QUEUE_INTEGRATION_RUN_ID);
  assert(Number.isSafeInteger(checkRunId) && checkRunId > 0);
} else if (mode === "prepare") {
  assert.equal(process.env.GITHUB_EVENT_NAME, "push");
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.equal(process.env.GITHUB_SHA, sha);
  checkRunId = Number(process.env.GITHUB_RUN_ID);
} else {
  const checked = event.workflow_run;
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_run");
  assert.equal(checked.name, "Check");
  assert.equal(checked.conclusion, "success");
  assert.equal(checked.event, "push");
  assert.equal(checked.head_branch, "main");
  assert.equal(checked.head_repository.full_name, "gholtzap/lux");
  assert.equal(checked.head_sha, sha);
  checkRunId = checked.id;
}
const run = (command, args, input) =>
  execFileSync(command, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 20 * 60 * 1000,
  }).trim();
assert.equal(run("git", ["rev-parse", "HEAD"]), sha);
const current = async (productionMainSha) => {
  if (queued)
    return queuedReleaseGate(queueCloud, {
      sha,
      mainSha,
      owner: process.env.GITHUB_RUN_ID,
      productionMainSha,
    });
  assert.equal(
    run("gh", [
      "api",
      "repos/gholtzap/lux/git/ref/heads/main",
      "--jq",
      ".object.sha",
    ]),
    sha,
    "A newer main commit replaced this release.",
  );
};
const selection = await current();
const app = process.env.FLY_APP;
assert.match(app, /^lux-[a-z0-9-]+$/);
for (const key of [
  "FLY_API_TOKEN",
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
])
  assert(process.env[key], `Missing ${key}.`);
const saveReceipt = () =>
  writeFile("release-receipt.json", JSON.stringify(receipt, null, 2) + "\n");
let receipt;
if (mode === "prepare") {
  const tested = JSON.parse(
    await readFile("test-results/checked-worker.json", "utf8"),
  );
  assert.equal(tested.sha, sha);
  const testedWorkerId = run("podman", [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    tested.image,
  ]);
  assert.equal(testedWorkerId, tested.image);
  assert.match(testedWorkerId, /^(sha256:)?[a-f0-9]{64}$/);
  const tag = `registry.fly.io/${app}:main-${sha}`;
  run("podman", ["tag", testedWorkerId, tag]);
  run(
    "podman",
    ["login", "registry.fly.io", "--username", "x", "--password-stdin"],
    process.env.FLY_API_TOKEN,
  );
  try {
    run("podman", ["push", "--digestfile", "/tmp/lux-release-digest", tag]);
  } finally {
    run("podman", ["logout", "registry.fly.io"]);
  }
  const digest = (await readFile("/tmp/lux-release-digest", "utf8")).trim();
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  const image = `registry.fly.io/${app}@${digest}`;
  await current();
  const output = run("vercel", [
    "deploy",
    "--prod",
    "--skip-domain",
    "--yes",
    "--env",
    `FLY_IMAGE=${image}`,
    "--env",
    `LUX_BILLING_MODE=${releasePaymentMethod() === "prepaid" ? "prepaid" : "customer_key"}`,
    "--build-env",
    `FLY_IMAGE=${image}`,
    "--meta",
    `luxSourceSha=${sha}`,
    "--meta",
    `luxMainSha=${mainSha}`,
    "--meta",
    `luxWorkerImage=${image}`,
  ]);
  const url = output
    .split(/\s+/)
    .findLast((value) => /^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/.test(value));
  assert(url, "No deployment URL was returned.");
  receipt = {
    sha,
    image,
    url,
    testedWorkerId,
    checkRunId,
    promoted: false,
    canonicalVerified: false,
    mainSha,
    ...(queued
      ? { queueOwner: process.env.GITHUB_RUN_ID, tree: selection.tree }
      : {}),
  };
} else {
  receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  assert.equal(receipt.sha, sha);
  assert.equal(receipt.checkRunId, checkRunId);
  if (queued) {
    assert.equal(receipt.mainSha, mainSha);
    assert.equal(receipt.queueOwner, process.env.GITHUB_RUN_ID);
  }
  assert.match(receipt.testedWorkerId, /^(sha256:)?[a-f0-9]{64}$/);
  assert(receipt.image.startsWith(`registry.fly.io/${app}@sha256:`));
}
const { image, url } = receipt;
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
assert.equal(detail.meta.luxWorkerImage, image);
if (queued) assert.equal(detail.meta.luxMainSha, mainSha);
Object.assign(receipt, { deploymentId: detail.id });
await saveReceipt();
if (mode === "prepare") {
  console.log("Checked production build saved. No traffic was moved.");
  process.exit(0);
}
if (queued) {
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
  await current(productionMainSha);
} else await current();
await vercelRequest(
  `/v10/projects/${encodeURIComponent(process.env.VERCEL_PROJECT_ID)}/promote/${encodeURIComponent(detail.id)}`,
  "POST",
);
Object.assign(receipt, { deploymentId: detail.id, promoted: true });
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
const response = await fetch("https://luxagent.dev", {
  signal: AbortSignal.timeout(30000),
});
assert.equal(response.status, 200);
Object.assign(receipt, {
  canonicalURL: "https://luxagent.dev",
  canonicalProjectId: alias.projectId,
  canonicalDeploymentId: alias.deploymentId,
  canonicalVerified: true,
});
await saveReceipt();
console.log(
  JSON.stringify({
    sha,
    image,
    deploymentId: detail.id,
    canonicalURL: "https://luxagent.dev",
  }),
);
