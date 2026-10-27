import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

const mode = process.argv[2];
assert(["prepare", "promote"].includes(mode), "Choose prepare or promote.");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, "gholtzap/lux");
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
const sha = process.env.RELEASE_SHA;
assert.match(sha, /^[a-f0-9]{40}$/);
let checkRunId;
if (mode === "prepare") {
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
const current = () =>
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
current();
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
  current();
  const output = run("vercel", [
    "deploy",
    "--prod",
    "--skip-domain",
    "--yes",
    "--env",
    `FLY_IMAGE=${image}`,
    "--build-env",
    `FLY_IMAGE=${image}`,
    "--meta",
    `luxSourceSha=${sha}`,
    "--meta",
    `luxWorkerImage=${image}`,
    "--token",
    process.env.VERCEL_TOKEN,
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
  };
} else {
  receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  assert.equal(receipt.sha, sha);
  assert.equal(receipt.checkRunId, checkRunId);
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
Object.assign(receipt, { deploymentId: detail.id });
await saveReceipt();
if (mode === "prepare") {
  console.log("Checked production build saved. No traffic was moved.");
  process.exit(0);
}
// Staged production builds cannot take traffic after a newer commit arrives.
current();
await vercelRequest(
  `/v10/projects/${encodeURIComponent(process.env.VERCEL_PROJECT_ID)}/promote/${encodeURIComponent(detail.id)}`,
  "POST",
);
Object.assign(receipt, { deploymentId: detail.id, promoted: true });
await saveReceipt();
let alias;
const expiresAt = Date.now() + 60000;
do {
  current();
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
current();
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
