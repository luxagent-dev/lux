// Failures: a preparation error cannot be retried after its configuration is
// fixed; an active lease, paid run, foreign checkpoint, or missing cleanup lets
// an operator admit duplicate paid work; retrying silently clears the hold.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

for (const mode of [
  "clean",
  "rejected-setup",
  "uncertain-setup",
  "paid",
  "unclean",
  "foreign",
  "active",
  "unheld",
  "automatic",
])
  test(`the real preparation retry handles ${mode} release evidence`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-preparation-retry-"));
    const owner = "12345";
    const release: any = {
      owner,
      sha: "source",
      mainSha: "main",
      tree: "tree",
      integrationRunId: 1,
      phase: "failed",
      passed: false,
      cleanupComplete: true,
      outcome: {
        owner,
        sha: "source",
        mainSha: "main",
        tree: "tree",
        attempt: 1,
        phase: "selected",
      },
    };
    const state: any = {
      version: 1,
      release: null,
      deployed: null,
      entries: [
        { number: 1, head: "head", phase: "release-failed", release },
        { number: 2, head: "latest", phase: "merged" },
      ],
    };
    if (["rejected-setup", "uncertain-setup"].includes(mode)) {
      release.outcome.phase = "accepting";
      release.acceptance = {
        sha: "source",
        passed: false,
        testNotCreated: true,
        cleanupComplete: true,
        recordsRemoved: true,
        chargeStable: true,
        estimatedMicros: 0,
        error:
          mode === "rejected-setup"
            ? "Acceptance POST /tests failed (409)."
            : "Network response was lost.",
      };
    }
    if (mode === "paid") release.acceptance = { runId: "paid-run" };
    if (mode === "unclean") release.cleanupComplete = false;
    if (mode === "foreign") release.outcome.sha = "other";
    if (mode === "active") state.release = { owner: "other" };
    await writeFile(join(dir, "event.json"), "{}");
    const client = new URL("../scripts/queue-github.mjs", import.meta.url).href;
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import {GithubQueue} from ${JSON.stringify(client)};
      import {writeFileSync} from 'node:fs';
      const state=${JSON.stringify(state)};
      Object.assign(GithubQueue.prototype, {
        load:async()=>state, save:async()=>writeFileSync('saved.json',JSON.stringify(state)), status:async()=>{},
        dispatchRelease:async()=>{throw Error('Retry started a release');},
        api:async()=>{throw Error('Retry performed an unexpected network action');}
      });
    `,
    );
    try {
      const run = promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/queue.mjs", import.meta.url).pathname,
          "retry-preparation",
        ],
        {
          cwd: dir,
          timeout: 10000,
          env: {
            ...process.env,
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            GITHUB_EVENT_PATH: join(dir, "event.json"),
            GITHUB_EVENT_NAME:
              mode === "automatic" ? "workflow_run" : "workflow_dispatch",
            QUEUE_PRODUCTION_HOLD: String(mode !== "unheld"),
            QUEUE_RETRY_RELEASE_OWNER: owner,
          },
        },
      );
      if (["clean", "rejected-setup"].includes(mode)) {
        await run;
        const saved = JSON.parse(
          await readFile(join(dir, "queue-receipt.json"), "utf8"),
        );
        assert.equal(saved.release, null);
        assert.deepEqual(
          saved.entries.map((e: any) => e.phase),
          ["merged", "merged"],
        );
        assert.equal(saved.entries[0].release.owner, owner);
        assert(saved.entries[0].release.preparationRetryRequestedAt);
      } else {
        await assert.rejects(run);
        await assert.rejects(readFile(join(dir, "saved.json")), {
          code: "ENOENT",
        });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
