import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export const migrateStagedDeployment = (url, sha) =>
  releaseOperation(url, sha, "migrate");
export const configureDiscordDeployment = (url, sha) =>
  releaseOperation(url, sha, "discord");
async function releaseOperation(url, sha, operation) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const deployment = new URL(url);
  assert.equal(deployment.protocol, "https:");
  assert.match(deployment.hostname, /^lux-[a-z0-9-]+\.vercel\.app$/);
  const requestUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  assert.equal(requestUrl.protocol, "https:");
  assert(requestUrl.hostname.endsWith(".actions.githubusercontent.com"));
  requestUrl.searchParams.set(
    "audience",
    `https://luxagent.dev/${operation === "migrate" ? "release-migrations" : "release-discord"}/${sha}`,
  );
  const response = await fetch(requestUrl, {
    headers: {
      authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
    },
    signal: AbortSignal.timeout(10000),
    redirect: "error",
  });
  assert(response.ok, `Release identity request failed (${response.status}).`);
  const { value: token } = await response.json();
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const directory = await mkdtemp("test-results/release-identity-");
  try {
    const headers = join(directory, "headers");
    await writeFile(
      headers,
      `Authorization: Bearer ${token}\nContent-Type: application/json\n`,
      { mode: 0o600 },
    );
    const output = execFileSync(
      "vercel",
      [
        "curl",
        `/api/release/${operation}`,
        "--deployment",
        url,
        "--",
        "--silent",
        "--show-error",
        "--fail-with-body",
        "--max-time",
        "70",
        "--request",
        "POST",
        "--header",
        `@${headers}`,
        "--data",
        JSON.stringify({ sha }),
      ],
      {
        encoding: "utf8",
        timeout: 90000,
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const receipt = JSON.parse(output);
    assert.equal(
      receipt.passed,
      true,
      "Production release operation did not pass.",
    );
    assert.equal(receipt.sha, sha);
    assert.equal(receipt.runId, process.env.GITHUB_RUN_ID);
    assert.equal(receipt.runAttempt, process.env.GITHUB_RUN_ATTEMPT || "1");
    if (operation === "discord") {
      assert.equal(receipt.configured, true);
      assert.match(receipt.applicationId || "", /^\d{15,22}$/);
      assert.equal(
        receipt.url,
        "https://luxagent.dev/api/integrations/discord/interactions",
      );
      return receipt;
    }
    assert.equal(
      receipt.storage?.passed,
      true,
      "Production evidence storage check did not pass.",
    );
    assert(
      Number.isInteger(receipt.schemaVersion) && receipt.schemaVersion > 0,
    );
    // Stdout carries the receipt; tell the operator on stderr.
    const restorePoint = receipt.migration?.restorePoint;
    if (restorePoint)
      console.error(
        `Applied migrations ${receipt.migration.applied.join(", ")}. To undo them, restore the production database to ${restorePoint.capturedAt} (log position ${restorePoint.lsn}).`,
      );
    return receipt;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
