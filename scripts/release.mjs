import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

// Only a successful main push check can start a production release.
assert.equal(process.env.GITHUB_ACTIONS, "true");
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
const checked = event.workflow_run;
const sha = process.env.RELEASE_SHA;
assert.equal(process.env.GITHUB_REPOSITORY, "gholtzap/lux");
assert.equal(checked.name, "Check");
assert.equal(checked.conclusion, "success");
assert.equal(checked.event, "push");
assert.equal(checked.head_branch, "main");
assert.equal(checked.head_repository.full_name, "gholtzap/lux");
assert.equal(checked.head_sha, sha);
assert.match(sha, /^[a-f0-9]{40}$/);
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
const tag = `registry.fly.io/${app}:main-${sha}`;
run(
  "podman",
  ["login", "registry.fly.io", "--username", "x", "--password-stdin"],
  process.env.FLY_API_TOKEN,
);
try {
  run("podman", [
    "build",
    "--label",
    `org.opencontainers.image.revision=${sha}`,
    "-f",
    "Dockerfile.worker",
    "-t",
    tag,
    ".",
  ]);
  run("podman", ["push", "--digestfile", "/tmp/lux-release-digest", tag]);
} finally {
  run("podman", ["logout", "registry.fly.io"]);
}
const digest = (await readFile("/tmp/lux-release-digest", "utf8")).trim();
assert.match(digest, /^sha256:[a-f0-9]{64}$/);
const image = `registry.fly.io/${app}@${digest}`;
current();
const auth = ["--token", process.env.VERCEL_TOKEN];
const output = run("vercel", [
  "deploy",
  "--prod",
  "--skip-domain",
  "--yes",
  "--env",
  `FLY_IMAGE=${image}`,
  "--meta",
  `luxSourceSha=${sha}`,
  "--meta",
  `luxWorkerImage=${image}`,
  ...auth,
]);
const url = output
  .split(/\s+/)
  .findLast((value) => /^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/.test(value));
assert(url, "No deployment URL was returned.");
const receipt = {
  sha,
  image,
  url,
  checkRunId: checked.id,
  promoted: false,
  canonicalVerified: false,
};
const saveReceipt = () =>
  writeFile("release-receipt.json", JSON.stringify(receipt, null, 2) + "\n");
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
assert.equal(detail.meta.luxSourceSha, sha);
assert.equal(detail.meta.luxWorkerImage, image);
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
