import {
  requireAcceptanceAllowance,
  acceptanceRunLimitCents,
  acceptanceRunLimitMicros,
} from "./release-allowance.mjs";
import { rejectedAcceptanceSetup } from "./queue-reconcile.mjs";
import { releasePaymentMethod } from "./release-payment.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const release = JSON.parse(await readFile("release-receipt.json", "utf8"));
assert.equal(release.sha, process.env.RELEASE_SHA);
assert.equal(release.canonicalVerified, true);
assert.match(release.url, /^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/);
const canonicalOrigin = "https://luxagent.dev";
assert.equal(release.canonicalURL || canonicalOrigin, canonicalOrigin);
const token = process.env.LUX_RELEASE_API_TOKEN;
assert(
  token?.startsWith("lux_"),
  "Missing the production acceptance account token.",
);
let paymentMethod = releasePaymentMethod();
const prefix = `release-${release.sha}`;
let receipt;
try {
  receipt = JSON.parse(await readFile("release-acceptance.json", "utf8"));
  assert.equal(receipt.sha, release.sha);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  receipt = { sha: release.sha, passed: false, paymentMethod };
}
// A resumed acceptance keeps its original payer, including older prepaid receipts.
receipt.paymentMethod ??=
  receipt.balanceBeforeMicros !== undefined ? "prepaid" : paymentMethod;
assert(
  ["prepaid", "customer_key"].includes(receipt.paymentMethod),
  "Invalid saved payment method.",
);
paymentMethod = receipt.paymentMethod;
const save = () =>
  writeFile("release-acceptance.json", JSON.stringify(receipt, null, 2) + "\n");
async function request(path, method = "GET", body, operation) {
  const response = await fetch(`https://luxagent.dev/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(operation ? { "idempotency-key": `${prefix}-${operation}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (method === "DELETE" && response.status === 404) return { deleted: true };
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    receipt.failedRequest ??= { method, path, status: response.status };
    await save();
    const reason =
      typeof detail.error === "string"
        ? `: ${detail.error.slice(0, 300)}`
        : ".";
    throw Error(
      `Acceptance ${method} ${path} failed (${response.status})${reason}`,
    );
  }
  return response.json();
}
async function until(check, attempts, message) {
  for (let i = 0; i < attempts; i++) {
    const result = await check();
    if (result) return result;
    if (i + 1 < attempts) await setTimeout(10000);
  }
  throw Error(message);
}
async function cleanup() {
  if (receipt.runId)
    await request(
      `/runs/${receipt.runId}/control`,
      "POST",
      { command: "stop" },
      "stop",
    );
  if (!receipt.testId) {
    const existing = (await request("/tests")).find(
      (test) => test.name === prefix,
    );
    if (!existing) {
      assert(
        rejectedAcceptanceSetup(receipt, release.sha),
        "No source-bound test remains; paid cleanup is not proved.",
      );
      Object.assign(receipt, {
        testNotCreated: true,
        cleanupComplete: true,
        recordsRemoved: true,
        chargeStable: true,
        estimatedMicros: 0,
      });
      await save();
      return;
    }
    receipt.testId = existing.id;
    receipt.projectId = existing.project_id;
    await save();
  }
  // Cleanup is repeatable. Do not cache a pending response with an idempotency key.
  const report = await until(
    () =>
      request(`/tests/${receipt.testId}/cleanup`, "POST", {}).then(
        (r) => r.cleanupComplete && r,
      ),
    24,
    "Production cleanup is still pending.",
  );
  assert(
    report.runs.every(
      (r) =>
        r.worker?.state === "retired" &&
        r.sessions.every((s) => s.closed) &&
        r.resources.every((r) => r.state === "complete"),
    ),
  );
  receipt.cleanup = report.runs.map(({ worker, sessions, resources }) => ({
    worker,
    sessions,
    resources,
  }));
  receipt.cleanupComplete = true;
  await save();
  if (receipt.agentId) await request(`/agents/${receipt.agentId}`, "DELETE");
  const agents = await request("/agents");
  for (const agent of agents.filter(
    (agent) => agent.projectId === receipt.projectId,
  ))
    await request(`/agents/${agent.id}`, "DELETE");
  if (receipt.projectId)
    await request(`/projects/${receipt.projectId}`, "DELETE");
  receipt.recordsRemoved = true;
  await save();
}
if (process.argv[2] === "cleanup") {
  if (!receipt.recordsRemoved) await cleanup();
} else if (!receipt.passed) {
  const approvedAllowanceCents = requireAcceptanceAllowance();
  receipt.approvedAllowanceCents = approvedAllowanceCents;
  await save();
  try {
    if (paymentMethod === "customer_key") {
      const key = await request("/account/openai-key");
      assert(
        key.configured && key.validated && !key.managed,
        "Acceptance needs a saved validated customer OpenAI key.",
      );
    }
    if (
      paymentMethod === "prepaid" &&
      receipt.balanceBeforeMicros === undefined
    ) {
      receipt.balanceBeforeMicros = (
        await request("/account/billing")
      ).availableUsdMicros;
      assert(
        receipt.balanceBeforeMicros >= acceptanceRunLimitMicros,
        "Acceptance needs $0.10 in prepaid credits. No automatic purchase is made.",
      );
      await save();
    }
    if (!receipt.runId) {
      // A previous deployment's cron can run for 60 seconds after promotion.
      await setTimeout(35000);
      await setTimeout(35000);
      const test = await request(
        "/tests",
        "POST",
        {
          name: prefix,
          project: {
            origin: release.url,
            name: prefix,
            notes:
              "Release acceptance. Public homepage only. No target writes.",
          },
        },
        "test",
      );
      receipt.testId = test.id;
      receipt.projectId = test.project.id;
      await save();
      const agent = await request(
        "/agents",
        "POST",
        {
          projectId: receipt.projectId,
          additionalOrigins: [canonicalOrigin],
          name: prefix,
          mode: "coverage",
          role: "Read-only homepage tester",
          task: "Open https://luxagent.dev/ directly in the browser and stay on this origin. Inspect the main heading and navigation. Save browser evidence and one passed or failed coverage result. Continue only read-only checks on this page until the operator stops the run. Do not follow links, sign in, submit forms, send messages, or report a target bug.",
          maxActions: 20,
          maxMinutes: 10,
          maxCostCents: acceptanceRunLimitCents,
          maxFindings: 1,
          intervalMinutes: 0,
          stopOnFinding: false,
          requireCleanup: true,
          notificationEvents: [],
          rules: [
            {
              path: "/",
              methods: ["GET", "HEAD"],
              effect: "resource",
              purpose: "test",
            },
          ],
        },
        "agent",
      );
      receipt.agentId = agent.id;
      await save();
      const preflight = await request(
        `/agents/${agent.id}/preflight`,
        "POST",
        { paymentMethod },
        "preflight",
      );
      assert.equal(
        preflight.ready,
        true,
        "Production acceptance preflight failed.",
      );
      const run = await request(
        `/agents/${agent.id}/runs`,
        "POST",
        { paymentMethod },
        "run",
      );
      receipt.runId = run.id;
      await save();
    }
    const run = { id: receipt.runId };
    if (!receipt.evidenceId) {
      assert(
        !receipt.cleanupComplete,
        "The previous test failed before saving passed evidence.",
      );
      const report = await until(
        async () => {
          const r = await request(`/runs/${run.id}`);
          assert(
            !["failed", "blocked", "stopped", "completed"].includes(
              r.run.state,
            ),
            `Run ended before operator Stop: ${r.run.state}.`,
          );
          assert(
            !r.coverage.some((c) => c.status === "failed"),
            "The homepage check failed.",
          );
          return (
            r.coverage.some(
              (c) => c.status === "passed" && c.evidenceIds.length,
            ) &&
            r.evidence.some((e) => e.kind === "browser") &&
            r
          );
        },
        90,
        "No passed browser check was saved within fifteen minutes.",
      );
      const machineId = report.cost.workerAttempts.at(-1)?.machineId;
      assert(machineId, "The run has no worker identity.");
      assert.match(process.env.FLY_APP, /^lux-[a-z0-9-]+$/);
      assert(process.env.FLY_API_TOKEN, "Missing Fly read access.");
      const workerResponse = await fetch(
        `https://api.machines.dev/v1/apps/${process.env.FLY_APP}/machines/${encodeURIComponent(machineId)}`,
        {
          headers: { authorization: `Bearer ${process.env.FLY_API_TOKEN}` },
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        },
      );
      assert(
        workerResponse.ok,
        `Worker inspection failed (${workerResponse.status}).`,
      );
      const machine = await workerResponse.json();
      receipt.workerImage = {
        machineId,
        digest: machine.image_ref?.digest,
        sourceSha:
          machine.image_ref?.labels?.["org.opencontainers.image.revision"],
      };
      await save();
      assert.equal(
        machine.config?.metadata?.lux_run,
        run.id,
        "Worker ownership does not match.",
      );
      assert.equal(
        receipt.workerImage.digest,
        release.image.split("@")[1],
        "The worker image does not match the checked release.",
      );
      assert.equal(
        receipt.workerImage.sourceSha,
        release.sha,
        "The worker source does not match the checked release.",
      );
      const evidence = report.evidence.find((e) => e.kind === "browser");
      const observed = await request(`/evidence/${evidence.id}`);
      assert.equal(
        new URL(observed.observation.url).origin,
        "https://luxagent.dev",
      );
      receipt.evidenceId = evidence.id;
      receipt.coverage = report.coverage;
      receipt.observation = {
        url: observed.observation.url,
        body: observed.observation.body,
      };
      await save();
    }
    if (!receipt.recordsRemoved) await cleanup();
    const stopped = await request(`/runs/${run.id}`);
    assert.equal(stopped.run.state, "stopped");
    assert.equal(stopped.run.stopReason, "Stopped by user");
    const cost = await until(
      async () => {
        const c = await request(`/runs/${run.id}/cost`);
        return (
          (paymentMethod === "prepaid"
            ? c.prepaid?.settledAt
            : !c.meteringUnknown) && c
        );
      },
      24,
      "Final production billing is still pending.",
    );
    assert.equal(cost.meteringUnknown, false);
    if (paymentMethod === "customer_key") {
      assert(
        Number.isSafeInteger(cost.totalEstimatedMicros) &&
          cost.totalEstimatedMicros >= 0 &&
          cost.totalEstimatedMicros <= acceptanceRunLimitMicros,
        "Acceptance usage exceeded its $0.10 projected limit.",
      );
      await setTimeout(35000);
      await setTimeout(35000);
      const repeated = await request(`/runs/${run.id}/cost`);
      assert.equal(repeated.meteringUnknown, false);
      assert.equal(
        repeated.totalEstimatedMicros,
        cost.totalEstimatedMicros,
        "Final usage estimate changed after cleanup.",
      );
      Object.assign(receipt, {
        passed: true,
        estimatedMicros: cost.totalEstimatedMicros,
        chargeStable: true,
        usageStable: true,
        completedAt: new Date().toISOString(),
      });
    } else {
      const { reservedMicros, chargedMicros } = cost.prepaid;
      assert.equal(reservedMicros, acceptanceRunLimitMicros);
      assert(
        Number.isSafeInteger(chargedMicros) &&
          chargedMicros >= 0 &&
          chargedMicros < reservedMicros,
      );
      const balance = (await request("/account/billing")).availableUsdMicros;
      assert.equal(
        balance,
        receipt.balanceBeforeMicros - chargedMicros,
        "The unused credits were not returned.",
      );
      // Cross another scheduled reconciliation before checking charge stability.
      await setTimeout(35000);
      await setTimeout(35000);
      const repeated = await request(`/runs/${run.id}/cost`);
      assert.equal(repeated.prepaid.chargedMicros, chargedMicros);
      assert.equal(repeated.prepaid.settledAt, cost.prepaid.settledAt);
      assert.equal(
        (await request("/account/billing")).availableUsdMicros,
        balance,
      );
      Object.assign(receipt, {
        passed: true,
        chargedMicros,
        returnedMicros: reservedMicros - chargedMicros,
        balanceAfterMicros: balance,
        chargeStable: true,
        completedAt: new Date().toISOString(),
      });
    }
    await save();
    console.log(JSON.stringify(receipt));
  } catch (error) {
    receipt.error = error.message;
    await save();
    throw error;
  } finally {
    if (!receipt.recordsRemoved) await cleanup();
  }
}
