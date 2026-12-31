import { nativeExecution, prepareNativeFix } from "./native-execution.ts";
import * as z from "zod";
import { isDeepStrictEqual } from "node:util";
import { agentSchema, ensure } from "./domain.ts";
import type { Agent, AgentInput } from "./domain.ts";
import type { Storage } from "./storage.ts";
import { regressionOutcome } from "./regression-result.ts";
import { prepareFix } from "./fix-check.ts";
import { guardLuxTestSchedule } from "./self-test.ts";
import { initialScheduleTime, scheduleEnabled } from "./schedule.ts";

export const regressionSettingsSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    intervalMinutes: z.number().int().min(0).max(10080),
    maxScheduledRuns: z.number().int().min(1).max(1000).optional(),
    maxMinutes: z.number().int().min(1).max(10).optional(),
    maxCostCents: z.number().int().min(1).max(100000).optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.intervalMinutes === 0 || input.maxScheduledRuns !== undefined,
    "Set a total run limit before enabling a regression schedule.",
  );

export async function saveRegression(store: Storage, findingId: string) {
  return store.transaction(async () => {
    const finding = await store.get("finding", findingId);
    const source = await store.get("run", finding.runId);
    ensure(
      !finding.pullRequest,
      "This bug was found on a preview. Save a regression test for a bug on the project's own address.",
      409,
    );
    if (nativeExecution(source)) {
      const prepared = await prepareNativeFix(store, findingId);
      const { findingId: checked } = prepared.nativeCheck;
      const existing = (await store.regressionAgents(checked)).find(
        (a) => a.nativeRegression?.findingId === checked,
      );
      if (existing) return existing;
      const input = agentSchema.parse({
        ...prepared.snapshot.agent,
        // A new test has its own schedule and no delegated identity.
        automationId: undefined,
        schedulePaymentMethod: undefined,
        name: finding.title.slice(0, 200),
        task: `Regression check: ${finding.expected}`,
        maxMinutes: Math.min(10, prepared.snapshot.agent.maxMinutes),
        notificationEvents: ["run.failed"],
        mode: "vanilla",
        intervalMinutes: 0,
        cronExpression: undefined,
      });
      return store.insert("agent", {
        ...input,
        nativeRegression: {
          ...prepared.nativeCheck,
          origin: prepared.snapshot.project.origin,
        },
      });
    }
    ensure(
      finding.status === "confirmed",
      "Only confirmed findings can be saved.",
      409,
    );
    const existing = (await store.regressionAgents(findingId)).find(
      (agent) => agent.regression?.findingId === findingId,
    );
    if (existing) return existing;
    const prepared = await prepareFix(store, findingId);
    ensure(
      prepared.check.steps.every((step) =>
        ["browser", "http"].includes(step.kind),
      ),
      "Save a web or HTTP procedure as a regression test.",
      409,
    );
    const input = agentSchema.parse({
      ...prepared.snapshot.agent,
      automationId: undefined,
      schedulePaymentMethod: undefined,
      name: finding.title.slice(0, 200),
      task: `Regression test: ${finding.expected}`,
      mode: "first",
      software: undefined,
      expectations: [],
      notificationEvents: ["run.failed"],
      intervalMinutes: 0,
      cronExpression: undefined,
      scheduleStartAt: undefined,
      scheduleEndAt: undefined,
      maxScheduledRuns: undefined,
      maxScheduledMinutes: undefined,
      maxScheduledCostCents: undefined,
      stopOnFinding: false,
    });
    return store.insert("agent", {
      ...input,
      regression: {
        ...prepared.check,
        origin: prepared.snapshot.project.origin,
      },
    });
  });
}

export async function regressionDetail(store: Storage, id: string) {
  const agent = await store.get("agent", id);
  ensure(
    agent.regression || agent.nativeRegression,
    "Regression test not found.",
    404,
  );
  return {
    agent,
    runs: (
      await store.listRuns({ agentId: id }, [
        "id",
        "createdAt",
        "state",
        "error",
        "stopReason",
        "uncertainWrite",
        "fixResult",
      ])
    ).map((run) => ({
      id: run.id,
      createdAt: run.createdAt,
      state: run.state,
      result: regressionOutcome(run),
      reason: run.error || run.stopReason,
      evidenceId: run.fixResult?.evidenceId,
      comparison: run.fixResult?.comparison,
      exportUrl: `/api/v1/runs/${run.id}/export`,
    })),
  };
}

export async function updateRegression(
  store: Storage,
  id: string,
  raw: unknown,
) {
  const input = regressionSettingsSchema.parse(raw);
  return store.transaction(async () => {
    const agent = await store.get("agent", id);
    ensure(
      agent.regression || agent.nativeRegression,
      "Regression test not found.",
      404,
    );
    // Total schedule counters are retained. Editing never renews a spent budget.
    const merged = agentSchema.parse({
      ...agent,
      ...input,
      cronExpression: undefined,
    });
    guardLuxTestSchedule(await store.active(), merged);
    return store.update("agent", id, {
      ...input,
      cronExpression: undefined,
      scheduleDisabledReason: undefined,
      nextRunAt: agent.archivedAt ? undefined : initialScheduleTime(merged),
      scheduleWaitingSince: undefined,
      scheduleBranchRetryAt: undefined,
    });
  });
}

export function protectRegression(agent: Agent, input: AgentInput) {
  if (!agent.regression && !agent.nativeRegression) return;
  const editable = new Set([
    "name",
    "intervalMinutes",
    "cronExpression",
    "scheduleTimeZone",
    "scheduleWindow",
    "scheduleStartAt",
    "scheduleEndAt",
    "maxScheduledRuns",
    "maxScheduledMinutes",
    "maxScheduledCostCents",
    "maxMinutes",
    "maxCostCents",
    "notificationEvents",
  ]);
  for (const [key, value] of Object.entries(agentSchema.parse(agent))) {
    ensure(
      editable.has(key) ||
        isDeepStrictEqual(value, input[key as keyof AgentInput]),
      "Regression steps, scope, and assertion cannot be changed. Save a new test from a confirmed finding.",
      409,
    );
  }
  ensure(input.maxMinutes <= 10, "Regression tests permit at most 10 minutes.");
  ensure(
    !scheduleEnabled(input) || input.maxScheduledRuns !== undefined,
    "Set a total run limit before enabling a regression schedule.",
  );
}
