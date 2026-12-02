import { prepareVerification } from "../src/verification.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { prepareNativeFix, saveNativeCheck } from "../src/native-execution.ts";
import { findingResolutions } from "../src/fix-check.ts";
import {
  verificationStatus,
  saveVerificationSettings,
} from "../src/verification-settings.ts";

// Failure cases: enabling silently starts old checks, toggling replenishes the
// lifetime budget, verification inherits the full exploration budget or a
// schedule, inconclusive results claim confirmation, and repeat reports overwrite
// verified evidence. PostgreSQL admission/concurrency are exercised in fix-feed-api.
test("verification is opt-in, budgets never reset, and a focused successful replay supplies verification facts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-verification-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        maxMinutes: 60,
        maxActions: 1000,
        maxCostCents: 20000,
      }),
    );
    const run = await new Runner(store).startRun(agent.id);
    store.update("run", run.id, { state: "completed" });
    const finding = store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title: "Download fails",
      severity: "low",
      status: "suspected",
      surface: "https://example.com/download",
      steps: "Click Download.",
      expected: "File downloads.",
      actual: "Nothing downloads.",
      impact: "Users cannot retrieve the file.",
      suggestedFix: "Return the saved file.",
      basis: "The download action promises a file.",
      evidenceIds: [],
      fingerprint: "download",
    });
    assert.equal(
      (await verificationStatus(store, project.id)).settings.enabled,
      false,
    );
    const prepared = await prepareNativeFix(store, finding.id);
    assert.equal(prepared.snapshot.agent.maxMinutes, 60);
    assert.equal(
      (
        await prepareVerification(store, finding.id, {
          verificationMaxMinutes: 20,
        })
      ).snapshot.agent.maxMinutes,
      20,
    );
    store.update("agent", agent.id, { verificationMaxMinutes: 12 });
    assert.equal(
      (
        await prepareVerification(store, finding.id, {
          verificationMaxMinutes: 20,
        })
      ).snapshot.agent.maxMinutes,
      12,
    );
    assert.equal(
      (
        await prepareVerification(
          store,
          finding.id,
          { verificationMaxMinutes: 20 },
          8,
        )
      ).snapshot.agent.maxMinutes,
      8,
    );
    store.update("agent", agent.id, { verificationMaxMinutes: undefined });
    assert.equal(
      (
        await prepareVerification(store, finding.id, {
          verificationMaxMinutes: 20,
        })
      ).snapshot.agent.maxMinutes,
      20,
    );
    assert.equal(prepared.snapshot.agent.maxActions, 50);
    assert.equal(prepared.snapshot.agent.maxCostCents, 25);
    assert.equal(prepared.snapshot.agent.maxFindings, 1);
    assert.equal(prepared.snapshot.agent.intervalMinutes, 0);
    await saveVerificationSettings(store, project.id, {
      enabled: true,
      maxCostCents: 20,
      totalBudgetCents: 60,
    });
    const enabledAt = store.get("project", project.id).verificationEnabledAt;
    store.update("project", project.id, { verificationReservedCents: 40 });
    await saveVerificationSettings(store, project.id, {
      enabled: false,
      maxCostCents: 20,
      totalBudgetCents: 60,
    });
    await saveVerificationSettings(store, project.id, {
      enabled: true,
      maxCostCents: 20,
      totalBudgetCents: 60,
    });
    assert.equal(
      (await verificationStatus(store, project.id)).reservedCents,
      40,
    );
    assert.equal(
      (await verificationStatus(store, project.id)).remainingCents,
      20,
    );
    assert(
      store.get("project", project.id).verificationEnabledAt! >= enabledAt!,
    );
    const check = await new Runner(store).startRun(agent.id, false, prepared);
    await saveNativeCheck(
      store,
      check,
      JSON.stringify({
        status: "inconclusive",
        expected: prepared.nativeCheck.expected,
        actual: "Access unavailable.",
        steps: "Open the page.",
        evidence: "Login required.",
        blockers: ["Login required."],
      }),
      [],
    );
    assert.equal(store.get("finding", finding.id).verifiedAt, undefined);
    await saveNativeCheck(
      store,
      check,
      JSON.stringify({
        status: "still_failing",
        expected: prepared.nativeCheck.expected,
        actual: "Nothing downloads.",
        steps: "Click Download.",
        evidence: "The request returns HTTP 500.",
        blockers: [],
      }),
      [],
    );
    assert.equal(
      store.get("finding", finding.id).verifiedAt,
      undefined,
      "An unfinished check cannot claim verification.",
    );
    store.update("run", check.id, { state: "completed" });
    const resolved = findingResolutions(
      [finding],
      [store.get("run", check.id)],
    )[0]!;
    assert.equal(
      resolved.status,
      "suspected",
      "Preserve stored compatibility status.",
    );
    assert.equal(resolved.verificationRunId, check.id);
    assert(resolved.verifiedAt);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
