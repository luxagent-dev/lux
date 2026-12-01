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

assert.notEqual(
  process.env.LUX_RELEASE_LIVE_ACCEPTANCE,
  "false",
  "Live acceptance is disabled for this release.",
);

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
  const run = receipt.runId
    ? (await request(`/runs/${receipt.runId}`)).run
    : undefined;
  if (
    run &&
    !(
      ["completed", "stopped", "failed"].includes(run.state) ||
      (run.state === "blocked" && run.completedAt)
    )
  )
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
        (!r.worker || r.worker.state === "retired") &&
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
        `Acceptance needs $${(acceptanceRunLimitCents / 100).toFixed(2)} in prepaid credits. No automatic purchase is made.`,
      );
      await save();
    }
    if (!receipt.runId) {
      // Draining -> ready once the previous cron window has elapsed. Work
      // between promotion and acceptance counts; old receipts wait in full.
      const promotedAt = Date.parse(release.promotedAt);
      const elapsed = Date.now() - promotedAt;
      const remaining =
        Number.isFinite(elapsed) && elapsed >= 0
          ? Math.max(0, 70000 - elapsed)
          : 70000;
      if (remaining) await setTimeout(remaining);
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
          mode: "vanilla",
          role: "Read-only homepage tester",
          task: "Open https://luxagent.dev/ directly in the browser and stay on this origin. Inspect the main heading and navigation. Save a small PNG screenshot of the main heading and navigation as /workspace/outputs/homepage.png and a factual observation including the actual browser URL and main heading as /workspace/outputs/homepage.txt, then return an empty findings report with any access blockers. Finish promptly. Do not follow links, sign in, submit forms, send messages, or report a target bug.",
          maxActions: 20,
          // Use the existing five-minute evidence window for provisioning and
          // browser work. The projected cost cap remains unchanged.
          maxMinutes: 5,
          maxCostCents: acceptanceRunLimitCents,
          maxFindings: 1,
          intervalMinutes: 0,
          stopOnFinding: false,
          // The hosted sandbox follows the read-only task; strict method rules
          // and enforced resource cleanup are local-worker capabilities.
          requireCleanup: false,
          notificationEvents: [],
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
      receipt.preflight = preflight;
      await save();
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
          const blockers =
            r.run.blockers || r.run.vanillaResult?.blockers || [];
          const failed =
            ["failed", "blocked"].includes(r.run.state) || blockers.length > 0;
          if (failed) {
            receipt.runFailure = {
              state: r.run.state,
              stopReason: r.run.stopReason,
              error: r.run.error,
              blockers,
            };
            await save();
          }
          let savedObservation, savedScreenshot, savedFailure;
          for (const artifact of r.evidence.filter(
            (e) => e.kind === "agent_artifact",
          )) {
            const observed = await request(`/evidence/${artifact.id}`);
            if (observed.action?.path === "/workspace/outputs/homepage.txt")
              savedObservation = observed;
            if (observed.action?.path === "/workspace/outputs/homepage.png")
              savedScreenshot = observed;
            if (
              [
                "/workspace/outputs/failure-context.json",
                "/workspace/outputs/browser/failure-context.json",
              ].includes(observed.action?.path)
            )
              savedFailure = observed;
          }
          if (failed) {
            receipt.runFailure.failureContext = savedFailure?.observation?.body;
            await save();
            throw Error(
              `Native acceptance failed: ${r.run.state}. ${blockers.join(" ")}`.trim(),
            );
          }
          assert.equal(r.run.execution, "openai_hosted");
          assert.equal(r.cost.workerAttempts.length, 1);
          assert(
            r.cost.workerAttempts.every((a) => !a.machineId),
            "A native run allocated a worker.",
          );
          if (savedObservation && savedScreenshot)
            return { ...r, savedObservation, savedScreenshot };
          if (["completed", "stopped"].includes(r.run.state)) {
            receipt.runFailure = {
              state: r.run.state,
              stopReason: r.run.stopReason,
              result: r.run.vanillaResult,
              missing: [
                ...(!savedObservation ? ["homepage.txt"] : []),
                ...(!savedScreenshot ? ["homepage.png"] : []),
              ],
            };
            await save();
            throw Error(
              `Native acceptance finished without ${receipt.runFailure.missing.join(" and ")}. ${r.run.stopReason || ""}`.trim(),
            );
          }
          return false;
        },
        30,
        "No native browser artifact was retained within five minutes.",
      );
      assert(report.run.sessionId, "The native run has no session identity.");
      receipt.execution = report.run.execution;
      receipt.sessionId = report.run.sessionId;
      const observed = report.savedObservation;
      assert.equal(
        new URL(observed.observation.url).origin,
        new URL(release.url).origin,
      );
      assert(
        typeof observed.observation.body === "string" &&
          observed.observation.body.includes(canonicalOrigin),
        "The saved browser observation has no canonical URL.",
      );
      assert(
        observed.observation.body
          .replace(/\s+/g, " ")
          .includes("Find bugs in your web app."),
        "The saved observation has no homepage heading.",
      );
      assert.equal(
        report.run.vanillaResult?.blockers?.length || 0,
        0,
        "The native agent reported an access blocker.",
      );
      const screenshot = report.savedScreenshot.observation.screenshot;
      assert.equal(
        screenshot?.mediaType,
        "image/png",
        "The native browser screenshot is missing.",
      );
      assert(typeof screenshot.data === "string");
      const image = Buffer.from(screenshot.data, "base64");
      assert(
        image.length <= 120000 &&
          image
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        "The native screenshot is invalid.",
      );
      await writeFile("native-acceptance.png", image);
      receipt.screenshotEvidenceId = report.savedScreenshot.id;
      receipt.evidenceId = observed.id;
      receipt.coverage = report.coverage;
      receipt.observation = {
        url: observed.observation.url,
        body: observed.observation.body,
      };
      await save();
    }
    if (!receipt.recordsRemoved) await cleanup();
    const stopped = await request(`/runs/${run.id}`);
    assert(["stopped", "completed"].includes(stopped.run.state));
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
          cost.totalEstimatedMicros <=
            Math.min(
              acceptanceRunLimitMicros,
              cost.budgetMicros ?? acceptanceRunLimitMicros,
            ),
        `Acceptance usage exceeded its $${(acceptanceRunLimitCents / 100).toFixed(2)} projected limit.`,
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
    if (process.env.FLY_APP && process.env.FLY_API_TOKEN) {
      assert.match(process.env.FLY_APP, /^lux-[a-z0-9-]+$/);
      const response = await fetch(
        `https://api.machines.dev/v1/apps/${process.env.FLY_APP}/machines`,
        {
          headers: { authorization: `Bearer ${process.env.FLY_API_TOKEN}` },
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        },
      );
      assert(response.ok, `Retired worker audit failed (${response.status}).`);
      const machines = await response.json();
      assert(Array.isArray(machines));
      const workers = machines.filter(
        (machine) =>
          machine.state !== "destroyed" && machine.config?.metadata?.lux_run,
      );
      assert.equal(workers.length, 0, "Legacy Fly workers still need cleanup.");
      receipt.remainingFlyWorkers = 0;
    }
    await save();
    console.log(JSON.stringify(receipt));
  } catch (error) {
    receipt.passed = false;
    receipt.error = error.message;
    await save();
    throw error;
  } finally {
    try {
      if (!receipt.recordsRemoved) await cleanup();
    } finally {
      if (!receipt.passed && receipt.runId) {
        try {
          const cost = await request(`/runs/${receipt.runId}/cost`);
          assert(
            Number.isSafeInteger(cost.totalEstimatedMicros) &&
              cost.totalEstimatedMicros >= 0,
          );
          receipt.estimatedMicros = cost.totalEstimatedMicros;
          receipt.meteringUnknown = cost.meteringUnknown;
        } catch (error) {
          receipt.costReadError = error.message;
        }
        await save();
      }
    }
  }
}
