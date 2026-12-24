import { MAX_RUN_SESSIONS, MAX_RUN_MINUTES } from "./run-limits.ts";
import { MAX_EVIDENCE_BODY, screenshotSchema } from "./finding-report.ts";
import * as z from "zod";
import {
  assertionSchema,
  assertionComparisonSchema,
  activityDetailsSchema,
  traceStepSchema,
} from "./domain.ts";
import { cleanupSchema } from "./tools.ts";

const id = z.string().uuid(),
  line = z.string().max(12000),
  ids = z.array(id).max(40);
export const workerRecords = {
  event: z
    .object({
      runId: id,
      message: line,
      details: activityDetailsSchema.optional(),
    })
    .strict(),
  evidence: z
    .object({
      runId: id,
      phase: z.enum(["explore", "verify", "cleanup"]),
      kind: z.enum([
        "http",
        "browser",
        "browser_network",
        "mcp",
        "computer",
        "trace",
      ]),
      action: z.record(z.string(), z.unknown()),
      observation: z
        .object({
          screenshot: screenshotSchema.optional(),
          status: z.number().int().min(100).max(599).optional(),
          url: z.string().max(4000).optional(),
          body: z.string().max(MAX_EVIDENCE_BODY).optional(),
          blocked: z.array(line).max(100).optional(),
        })
        .passthrough(),
      contextId: id,
      trace: traceStepSchema.optional(),
    })
    .strict(),
  finding: z
    .object({
      runId: id,
      projectId: id,
      title: line,
      severity: z.enum(["low", "medium", "high", "critical"]),
      surface: line,
      expected: line,
      basis: line,
      actual: line,
      steps: line,
      evidenceIds: ids,
      assertion: assertionSchema.optional(),
      status: z.enum([
        "suspected",
        "candidate",
        "confirmed",
        "rejected",
        "unresolved",
        "duplicate",
      ]),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      method: z.string().max(10).optional(),
      verification: line.optional(),
      duplicateOf: id.optional(),
      duplicateReason: line.optional(),
      verifiedAt: z.string().datetime().optional(),
      observedAt: z.string().datetime().optional(),
      regressionOf: id.optional(),
      comparisonRetries: z.number().int().min(0).max(3).optional(),
    })
    .strict(),
  resource: cleanupSchema
    .extend({
      runId: id,
      contextId: id,
      phase: z.enum(["explore", "verify"]),
      candidateId: id.optional(),
      state: z.enum(["pending", "complete", "failed"]),
      error: line.optional(),
    })
    .strict(),
  coverage: z
    .object({
      runId: id,
      key: z.string().min(1).max(100),
      description: line,
      status: z.enum(["planned", "passed", "bug", "blocked"]),
      evidenceIds: ids,
    })
    .strict(),
};
export const runPatch = z
  .object({
    fixIndex: z.number().int().min(0).max(40).optional(),
    fixInFlight: z.boolean().optional(),
    fixContext: id.optional(),
    fixEvidenceId: id.optional(),
    fixResult: z
      .object({
        status: z.enum(["fixed", "still_failing"]),
        evidenceId: id,
        observedAt: z.string().datetime().optional(),
        comparison: assertionComparisonSchema.optional(),
      })
      .strict()
      .optional(),
    state: z
      .enum([
        "queued",
        "running",
        "verifying",
        "pausing",
        "paused",
        "stopping",
        "cleaning",
        "completed",
        "stopped",
        "blocked",
        "failed",
      ])
      .optional(),
    phase: z.enum(["explore", "verify"]).optional(),
    sessionId: z.string().max(200).nullish(),
    ignoredTurnId: z.string().max(200).nullish(),
    sessionRecoveryAttempted: z.boolean().optional(),
    idleContinuation: z
      .object({
        actions: z.number().int().min(0),
        attempts: z.number().int().min(0).max(3),
      })
      .optional(),
    explorerSessionId: z.string().max(200).nullish(),
    verifierSessionIds: z
      .array(z.string().max(200))
      .max(MAX_RUN_SESSIONS)
      .optional(),
    candidateId: id.nullish(),
    deadline: z.number().int().positive().optional(),
    remainingMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_RUN_MINUTES * 60000)
      .optional(),
    stopReason: line.nullish(),
    error: line.nullish(),
    cleanPasses: z.number().int().min(0).max(1000).optional(),
    discoveryVersion: z.number().int().min(0).optional(),
    completionRequested: z.boolean().optional(),
    sessionCreating: z.boolean().optional(),
    remoteClosed: z.boolean().optional(),
    toolCalls: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    passEvidenceAt: z.string().datetime().optional(),
    sessionAttempt: id.optional(),
    uncertainWrite: z.boolean().optional(),
  })
  .strict();
