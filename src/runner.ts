import { projectRepository } from "./repository-address.ts";
import { defaultInvestigation } from "./repository-admission.ts";
import { prepareVerification } from "./verification.ts";
import { toolCallPhase } from "./tools.ts";
import type {
  NativeFixPreparation,
  PreviewPreparation,
} from "./native-execution.ts";
import { executionSignal } from "./execution-scope.ts";
import { RepairWorkspace } from "./repair-workspace.ts";
import { testDataRule, testingInstructions } from "./agent-instructions.ts";
import { repairTools, repairArgs, repairInstructions } from "./repair-plan.ts";
import type { RepairPayload, RepairResult } from "./repair-plan.ts";
import type { RepairPreparation } from "./repair.ts";
import { runLimits } from "./run-limits.ts";
import {
  nextEligibleScheduleTime,
  scheduleDue,
  scheduleStartFailed,
  scheduleEnabled,
  scheduleStopReason,
} from "./schedule.ts";
import { toolActivity } from "./activity.ts";
import { randomUUID } from "node:crypto";
import { APIError } from "openai";
import type { Storage } from "./storage.ts";
import { Executor } from "./executor.ts";
import type { ConnectorTargetPolicy } from "./connector-target-policy.ts";
import { AgentsAPI, providerTurnError } from "./provider.ts";
import type { PendingAction, ToolResult } from "./provider.ts";
import { schemas, toolDefinitions } from "./tools.ts";
import {
  evidenceText,
  evidenceSummary,
  recentTestEvidence,
  ensure,
  scopeOverlap,
  runScope,
  ScopeConflictError,
  sameEndpoint,
  inScope,
  fingerprint,
  checkAssertion,
  evaluateAssertion,
  canPropose,
  UserError,
  agentSchema,
} from "./domain.ts";
import type {
  Run,
  Evidence,
  Finding,
  Resource,
  PaymentMethod,
} from "./domain.ts";
import { matchingFixEvidence } from "./fix-check.ts";
import type { FixPreparation } from "./fix-check.ts";
import { softwareSurface } from "./software-plan.ts";
import { currentModel, modelPrice, runModel } from "./models.ts";
import { selectedPaymentMethod, PREPAID_MARKUP_PERCENT } from "./prepaid.ts";
import { activeLuxTest } from "./self-test.ts";
import { BrowserObservationPresenter } from "./browser-observation.ts";
import { modelToolResult } from "./finding-report.ts";
import {
  traceStep,
  spanId,
  saveTrace,
  activeTrace,
  traceContext,
} from "./traces.ts";
import { terminalRun } from "./run-transitions.ts";

export class Runner {
  store: Storage;
  executor: Executor;
  api: AgentsAPI;
  owner = randomUUID();
  busy = new Set<string>();
  timer?: ReturnType<typeof setInterval>;
  heartbeat?: ReturnType<typeof setInterval>;
  closing = false;
  private browserObservations = new BrowserObservationPresenter();
  repairWorkspaces = new Map<string, RepairWorkspace>();
  publishRepair?: (run: Run, payload: RepairPayload) => Promise<RepairResult>;
  tools(run: Run) {
    return run.repair
      ? repairTools
      : toolDefinitions(
          run.phase,
          run.snapshot.agent.mcpTools.length > 0,
          run.snapshot.agent.software,
        );
  }
  async closeRepair(runId: string) {
    const workspace = this.repairWorkspaces.get(runId);
    if (workspace) {
      await workspace.close();
      this.repairWorkspaces.delete(runId);
    }
  }

  constructor(
    store: Storage,
    api = new AgentsAPI(),
    policy?: ConnectorTargetPolicy,
  ) {
    this.store = store;
    this.api = api;
    this.api.readImage = async (id) => {
      const evidence = await this.store.get("evidence", id);
      return evidence.attachmentsOmitted?.includes("screenshot")
        ? null
        : evidence.observation.screenshot;
    };
    this.executor = new Executor(store, policy);
  }
  async startFix(findingId: string): Promise<Run> {
    const fix = await prepareVerification(this.store, findingId);
    return this.startRun(fix.snapshot.agent.id, false, fix);
  }
  async startRun(
    agentId: string,
    scheduled = false,
    fix?:
      | FixPreparation
      | RepairPreparation
      | NativeFixPreparation
      | PreviewPreparation,
    source: Run["source"] = scheduled ? "schedule" : "api",
    paymentMethod?: PaymentMethod,
  ): Promise<Run> {
    return await this.store.transaction(async () => {
      const savedAgent =
        fix?.snapshot.agent || (await this.store.get("agent", agentId));
      const prepaid =
        selectedPaymentMethod(paymentMethod, savedAgent.model) === "prepaid";
      ensure(
        !savedAgent.archivedAt,
        "Restore this agent before running it.",
        409,
      );
      agentSchema.parse(savedAgent);
      if (!fix && savedAgent.regression) {
        const project = await this.store.get("project", savedAgent.projectId);
        ensure(
          project.origin === savedAgent.regression.origin,
          "The regression target origin changed. Save a new test for this target.",
          409,
        );
        fix = {
          snapshot: { agent: savedAgent, project },
          check: savedAgent.regression,
        };
      }
      if (!fix && savedAgent.nativeRegression) {
        const project = await this.store.get("project", savedAgent.projectId);
        ensure(
          project.origin === savedAgent.nativeRegression.origin,
          "The regression target origin changed. Save a new test for this target.",
          409,
        );
        fix = {
          snapshot: { agent: savedAgent, project },
          nativeCheck: savedAgent.nativeRegression,
        };
      }
      const agent = { ...(fix?.snapshot.agent || savedAgent) },
        savedProject =
          fix?.snapshot.project ||
          (await this.store.get("project", agent.projectId));
      const project = agent.connectorId
        ? { ...savedProject, allowLocal: true }
        : savedProject;
      if (agent.execution === "local_worker" && agent.mode === "vanilla")
        agent.mode = "coverage";
      const now = Date.now();
      if (scheduled)
        ensure(
          scheduleDue(agent, now),
          "The schedule does not permit a run now.",
          409,
        );
      const active = await this.store.active();
      ensure(
        !activeLuxTest(active),
        "A Lux test run is active. Wait for it to end before starting another run.",
        409,
      );
      const own = active.find((run) => run.agentId === agentId);
      // Dispatch runs due schedules before manual waits. A schedule that
      // starts in between must leave the person's request in the queue.
      if (
        own &&
        !scheduled &&
        !fix &&
        agent.queuedStart &&
        !project.privateRepository &&
        projectRepository(project)
      )
        throw new ScopeConflictError(own.id, own.snapshot.agent.name);
      ensure(!own, "This agent already has an unfinished run.", 409);
      const investigation = !fix
        ? defaultInvestigation(agent, project)
        : undefined;
      const oneBug = Boolean(
        fix && ("nativeCheck" in fix || "check" in fix || "repair" in fix),
      );
      const conflict = active.find((r) =>
        scopeOverlap({ agent, project, investigation, oneBug }, runScope(r)),
      );
      if (conflict)
        throw new ScopeConflictError(conflict.id, conflict.snapshot.agent.name);
      const repair = fix && "repair" in fix ? fix.repair : undefined;
      const replay = fix && "check" in fix ? fix : undefined;
      if (agent.model) agent.model = currentModel(agent.model);
      const model = runModel(agent.model);
      const run = await this.store.insert("run", {
        agentId,
        ...(investigation ? { investigation } : {}),
        ...(agent.execution === "local_worker"
          ? { execution: "local_worker" as const }
          : {}),
        scheduled,
        source,
        model: replay ? "No model — saved procedure replay" : model,
        billing: {
          mode: prepaid ? "prepaid" : "customer_key",
          modelPayer: "customer",
          markupPercent: prepaid ? PREPAID_MARKUP_PERCENT : 0,
          budgetIncludesMarkup: prepaid,
          ...(prepaid ? { usageVersion: 3 as const } : {}),
          modelPrice: modelPrice(model),
        },
        ...(fix && "nativeCheck" in fix
          ? { nativeCheck: fix.nativeCheck }
          : {}),
        ...(fix && "pullRequest" in fix && fix.pullRequest
          ? { pullRequest: fix.pullRequest }
          : {}),
        ...(replay
          ? { fixCheck: replay.check, fixIndex: 0 }
          : repair
            ? {
                repair,
                prompts: {
                  explore: repairInstructions,
                  verify: repairInstructions,
                },
              }
            : agent.mode === "vanilla"
              ? {}
              : {
                  prompts: {
                    explore: this.instructions({
                      model,
                      snapshot: { agent, project },
                      phase: "explore",
                    }),
                    verify: this.instructions({
                      model,
                      snapshot: { agent, project },
                      phase: "verify",
                    }),
                  },
                }),
        snapshot: { agent, project },
        state: "queued",
        phase: replay ? "verify" : "explore",
        verifierSessionIds: [],
        actions: 0,
        deadline: Date.now() + agent.maxMinutes * 60000,
      });
      await this.store.event(run.id, "Run queued.");
      const month = new Date(now).toISOString().slice(0, 7);
      const scheduledRunsTotal =
        (agent.scheduledRunsTotal ?? 0) + (scheduled ? 1 : 0);
      const scheduledReservedMinutes =
        (agent.scheduledReservedMinutes ??
          (agent.scheduledRunsTotal ?? 0) * (agent.maxMinutes + 10)) +
        (scheduled ? agent.maxMinutes + 10 : 0);
      const scheduledCostCapacityCents =
        (agent.scheduledCostCapacityCents ??
          (agent.scheduledRunsTotal ?? 0) * (agent.maxCostCents ?? 0)) +
        (scheduled ? (agent.maxCostCents ?? 0) : 0);
      const nextAgent = {
        ...agent,
        scheduledRunsTotal,
        scheduledReservedMinutes,
        scheduledCostCapacityCents,
      };
      const stopReason = scheduled
        ? scheduleStopReason(nextAgent, now)
        : undefined;
      const nextRunAt =
        scheduled && !stopReason
          ? nextEligibleScheduleTime(agent, now)
          : agent.nextRunAt;
      await this.store.update("agent", agentId, {
        lastRunAt: now,
        ...(scheduleEnabled(agent)
          ? { nextRunAt: nextRunAt ?? undefined }
          : {}),
        ...(scheduled
          ? {
              lastScheduledRunAt: now,
              lastScheduleSkipReason: undefined,
              scheduleWaitingSince: undefined,
              scheduleBranchRetryAt: undefined,
              scheduledRunsTotal,
              scheduledReservedMinutes,
              scheduledCostCapacityCents,
            }
          : {}),
        ...(stopReason || (scheduled && !nextRunAt)
          ? {
              intervalMinutes: 0,
              cronExpression: undefined,
              nextRunAt: undefined,
              scheduleDisabledReason: stopReason ?? "Schedule end reached.",
            }
          : {}),
        ...(scheduled
          ? {
              scheduledMonth: month,
              scheduledRuns:
                (agent.scheduledMonth === month
                  ? (agent.scheduledRuns ?? 0)
                  : 0) + 1,
            }
          : {}),
      });
      return run;
    });
  }
  async control(runId: string, command: string, message?: string) {
    const run = await this.store.get("run", runId);
    ensure(
      !run.fixCheck || command !== "message",
      "A fix check cannot change its saved procedure.",
      409,
    );
    if (command === "pause") {
      ensure(
        ["running", "verifying", "queued"].includes(run.state),
        "This run cannot be paused now.",
        409,
      );
      await this.store.update("run", runId, {
        state: "pausing",
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
      await this.store.event(
        runId,
        "Pause requested. New test actions are blocked.",
      );
    } else if (command === "resume") {
      agentSchema.parse(run.snapshot.agent);
      ensure(
        ["paused", "blocked"].includes(run.state),
        "Only a paused or blocked run can resume.",
        409,
      );
      ensure(
        !run.sessionCreating,
        "Session creation needs reconciliation. Stop this run before starting another.",
        409,
      );
      ensure(
        !run.uncertainWrite,
        "An external write has an unknown result. Stop this run and inspect its evidence; it cannot safely resume.",
        409,
      );
      ensure(
        !(await this.store.forRun("resource", runId)).some(
          (r) => r.state === "failed",
        ),
        "Cleanup is unfinished. Use Stop to recheck resource absence.",
        409,
      );
      if (run.sessionId)
        await this.message(
          runId,
          run.sessionId,
          message ||
            "Resume within the same scope. Inspect current state before any write. Do not repeat uncertain operations.",
        );
      if ((await this.store.get("run", runId)).state !== run.state)
        return await this.store.get("run", runId);
      await this.store.update("run", runId, {
        state:
          run.phase === "verify"
            ? "verifying"
            : run.sessionId
              ? "running"
              : "queued",
        error: undefined,
        deadline:
          Date.now() +
          (run.remainingMs ?? Math.max(0, run.deadline - Date.now())),
      });
      await this.store.event(runId, "Run resumed.");
    } else if (command === "stop") {
      ensure(!terminalRun(run.state), "Run has already ended.", 409);
      await this.store.update("run", runId, {
        state: "stopping",
        stopReason: "Stopped by user",
      });
      await this.store.event(
        runId,
        "Stop requested. Cleanup will follow the current operation.",
      );
    } else if (command === "message") {
      ensure(
        message && message.trim().length <= 10000,
        "Enter a message of at most 10,000 characters.",
      );
      ensure(
        run.sessionId &&
          ["running", "verifying", "paused", "blocked"].includes(run.state),
        "No active session for this message.",
        409,
      );
      ensure(
        ["running", "verifying"].includes(run.state),
        "Resume the run before sending instructions.",
        409,
      );
      await this.message(runId, run.sessionId, message);
      await this.store.event(
        runId,
        `User instruction: ${this.executor.redact(message)}`,
      );
    } else throw new Error("Unknown run command.");
    return await this.store.get("run", runId);
  }
  instructions(
    run: Pick<Run, "snapshot" | "phase" | "prompts" | "model">,
  ): string {
    if (run.prompts) return run.prompts[run.phase];
    return `${testingInstructions(run.snapshot.agent.systemPrompt)}
Use the supplied tools for target access and saved evidence. Test meaningful user journeys; choose your own investigation strategy.
Before reporting a candidate, establish the expected behavior and save an observation that violates it. Reproduce it with a fresh identity in this session, read known_findings, and call verdict. A duplicate is not a new finding. Do not report behavior that a known finding marks notABug; the team accepts it. Do not claim independent review by another agent.
Report up to ${run.snapshot.agent.maxFindings} distinct worthwhile reproduced findings with meaningful user impact. When the limits are reached, or nothing reachable is left to test, use finish with an honest summary of what was tested and its limits. Use report_blocker for missing access; never invent a finding.
Use {{login:username}}, {{login:password}} and {{login:totp}} (the current authenticator code) only as complete browser fill or JSON/form field values. Approved software commands and target scope are enforced by the supplied tools. ${testDataRule(run.snapshot.project, run.snapshot.agent)}
Project: ${JSON.stringify(this.executor.redact(run.snapshot.project))}
Assignment: ${JSON.stringify(this.executor.redact(run.snapshot.agent))}`;
  }

  async sessionInput(run: Run) {
    if (run.repair)
      return JSON.stringify({
        bug: run.repair,
        instruction: repairInstructions,
      });
    const candidate = run.candidateId
      ? await this.store.get("finding", run.candidateId)
      : null;
    if (candidate)
      return JSON.stringify({
        candidate,
        knownFindings: await this.store.knownFindings(run.id, {
          surface: candidate.surface,
          query: candidate.title.slice(0, 300),
        }),
        ...(run.continuation
          ? {
              allowance: runLimits(run),
              actionsUsed: run.actions,
              instruction:
                "Continue verification with this new allowance within the original scope. Use a fresh identity. Inspect current state before writes; prior cleanup is complete and old evidence is historical.",
            }
          : {}),
        evidence: (
          await Promise.all(
            candidate.evidenceIds.map(async (id) =>
              this.store.get("evidence", id),
            ),
          )
        ).map(evidenceText),
      });
    if (!run.continuation)
      return JSON.stringify({
        instruction:
          "Begin the assigned test. Read the known bugs, then use real product operations. Use known_findings for more history as needed.",
        knownFindings: await this.store.knownFindings(run.id, {}),
      });
    return JSON.stringify({
      instruction:
        "Continue the saved test within its original scope. First use inspect_run to read saved coverage, findings, evidence and completed cleanup. Browser identities and temporary passwords from earlier workers no longer exist. Establish a fresh identity and inspect current state before any write. Do not repeat completed or uncertain writes. Work on unfinished coverage; keep prior findings and evidence. If sign-in is needed, report the exact missing access. Old evidence records prior observations, not current state.",
      allowance: runLimits(run),
      actionsUsed: run.actions,
      coverage: await this.store.forRun("coverage", run.id),
      findings: await this.store.forRun("finding", run.id),
      knownFindings: await this.store.knownFindings(run.id, {}),
    });
  }
  async message(runId: string, sessionId: string, message: string) {
    const turn = await this.api.latestTurn(sessionId);
    // Input acceptance does not mean the new turn is visible yet.
    await this.store.update("run", runId, {
      ignoredTurnId:
        turn && ["completed", "cancelled", "failed"].includes(turn.status)
          ? turn.id
          : undefined,
    });
    await this.api.message(sessionId, message);
  }
  async begin() {
    ensure(
      await this.store.claim(this.owner),
      "Another Lux worker owns this database.",
    );
    this.heartbeat = setInterval(async () => {
      if (!(await this.store.claim(this.owner))) {
        this.closing = true;
        clearInterval(this.timer);
      }
    }, 5000);
    for (const run of await this.store.active()) {
      if (["running", "verifying", "pausing", "queued"].includes(run.state)) {
        await this.store.update("run", run.id, {
          state: "pausing",
          remainingMs: Math.max(0, run.deadline - Date.now()),
        });
        await this.store.event(
          run.id,
          "Worker restarted. Pausing for state review; browser identities were reset.",
        );
      }
    }
    this.timer = setInterval(() => void this.tick(), 1000);
    await this.tick();
  }
  async tick() {
    if (this.closing) return;
    for (const agent of await this.store.list("agent"))
      if (
        scheduleEnabled(agent) &&
        agent.nextRunAt &&
        agent.nextRunAt <= Date.now()
      ) {
        const advance = async (from: number, skipReason?: string) => {
          const nextRunAt = nextEligibleScheduleTime(agent, from);
          await this.store.update(
            "agent",
            agent.id,
            nextRunAt
              ? {
                  nextRunAt,
                  ...(skipReason
                    ? {
                        skippedScheduledRuns:
                          (agent.skippedScheduledRuns ?? 0) + 1,
                        lastScheduleSkipReason: skipReason,
                      }
                    : {}),
                }
              : {
                  intervalMinutes: 0,
                  cronExpression: undefined,
                  nextRunAt: undefined,
                  scheduleDisabledReason: "Schedule end reached.",
                  ...(skipReason
                    ? {
                        skippedScheduledRuns:
                          (agent.skippedScheduledRuns ?? 0) + 1,
                        lastScheduleSkipReason: skipReason,
                      }
                    : {}),
                },
          );
        };
        const reason = scheduleStopReason(agent);
        if (reason) {
          await this.store.update("agent", agent.id, {
            intervalMinutes: 0,
            cronExpression: undefined,
            nextRunAt: undefined,
            scheduleDisabledReason: reason,
          });
          continue;
        }
        const now = new Date();
        if (
          agent.scheduledMonth === now.toISOString().slice(0, 7) &&
          (agent.scheduledRuns ?? 0) >= agent.scheduleWindow.maxRunsPerMonth
        ) {
          const month = Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth() + 1,
            1,
          );
          await advance(month - 1);
          continue;
        }
        if (!scheduleDue(agent)) {
          await advance(
            Math.max(
              agent.lastScheduledRunAt ?? 0,
              Date.now() - agent.intervalMinutes * 60000,
            ),
          );
          continue;
        }
        const project = await this.store.get("project", agent.projectId);
        const conflict = (await this.store.active()).some(
          (run) =>
            run.agentId === agent.id ||
            scopeOverlap({ agent, project }, runScope(run)),
        );
        if (
          conflict ||
          ((agent.cronExpression ||
            agent.maxScheduledRuns ||
            agent.scheduleEndAt) &&
            Date.now() - agent.nextRunAt > 120000)
        ) {
          await advance(
            Date.now(),
            conflict
              ? "A matching run was still active."
              : "The scheduled time was missed.",
          );
          continue;
        }
        try {
          await this.startRun(agent.id, true);
        } catch (error) {
          await advance(
            Date.now(),
            error instanceof UserError
              ? this.executor.redact(error.message)
              : scheduleStartFailed,
          );
        }
      }
    // Each run is user-created. Concurrent work never expands into extra explorers.
    for (const run of await this.store.active())
      if (
        !this.busy.has(run.id) &&
        !["paused", "blocked"].includes(run.state)
      ) {
        this.busy.add(run.id);
        void this.step(run.id)
          .catch(async (error) => {
            const current = await this.store.get("run", run.id);
            const message = this.executor.redact(
              error instanceof Error ? error.message : "Run failed.",
            );
            await this.store.update("run", run.id, {
              state: "blocked",
              error: message,
              remainingMs: Math.max(0, current.deadline - Date.now()),
            });
            await this.store.event(run.id, `Run blocked: ${message}`);
          })
          .finally(() => this.busy.delete(run.id));
      }
  }
  async step(runId: string) {
    executionSignal()?.throwIfAborted();
    let run = await this.store.get("run", runId);
    if (run.state === "pausing") {
      if (run.sessionId) {
        await this.api.cancel(run.sessionId);
        if (
          !["idle", "failed"].includes(
            (await this.api.retrieve(run.sessionId)).status,
          )
        )
          return;
      }
      if ((await this.store.get("run", runId)).state === "pausing")
        await this.store.update("run", runId, { state: "paused" });
      return;
    }
    if (run.state === "stopping" || run.state === "cleaning") {
      await this.cleanup(run);
      return;
    }
    if (Date.now() >= run.deadline) {
      await this.store.update("run", runId, {
        state: "stopping",
        stopReason: "Run limit reached",
      });
      return;
    }
    if (run.completionRequested) {
      await this.store.update("run", runId, { state: "cleaning" });
      return;
    }
    if (run.fixCheck) return this.stepFix(run);
    if (!run.sessionId) {
      ensure(
        !run.sessionCreating,
        "Session creation outcome is unknown. Reconcile before retrying.",
      );
      await this.store.update("run", runId, { sessionCreating: true });
      const input = await this.sessionInput(run);
      const attempt = randomUUID();
      await this.store.update("run", runId, { sessionAttempt: attempt });
      const session = await this.api
        .create(
          this.instructions(run),
          this.tools(run),
          input,
          runId,
          attempt,
          currentModel(run.model),
        )
        .catch(async (error: unknown) => {
          if (
            error instanceof APIError &&
            error.status &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408
          )
            await this.store.update("run", runId, { sessionCreating: false });
          const current = await this.store.get("run", runId);
          // The server clears this flag only when no session was started.
          if (
            !current.sessionCreating &&
            !current.sessionId &&
            ["pausing", "stopping"].includes(current.state)
          )
            return;
          throw error;
        });
      if (!session) return;
      if (currentModel(session.agent.model) !== currentModel(run.model)) {
        await this.api.cancel(session.id);
        throw new Error("The provider returned a different model.");
      }
      const current = await this.store.get("run", runId);
      await this.store.update("run", runId, {
        sessionId: session.id,
        sessionCreating: false,
        state: ["pausing", "stopping"].includes(current.state)
          ? current.state
          : run.phase === "verify"
            ? "verifying"
            : "running",
        ...(run.phase === "verify"
          ? { verifierSessionIds: [...run.verifierSessionIds, session.id] }
          : { explorerSessionId: session.id }),
      });
      await this.store.event(
        runId,
        run.phase === "verify"
          ? "Independent verification started."
          : "Agent started.",
      );
      return;
    }
    const session = await this.api.retrieve(run.sessionId);
    ensure(
      currentModel(session.agent.model) === currentModel(run.model),
      "Unexpected model in session.",
    );
    for (const action of session.required_actions) {
      if (session.status === "failed") break;
      run = await this.store.get("run", runId);
      if (
        !["running", "verifying"].includes(run.state) ||
        session.id !== run.sessionId ||
        run.completionRequested
      )
        break;
      ensure(action.type === "function_call", "Unexpected environment action.");
      await this.execute(run, action);
    }
    if (session.status === "idle" || session.status === "failed") {
      const turn = await this.api.latestTurn(session.id);
      const current = await this.store.get("run", runId);
      if (
        (session.status !== "failed" &&
          (!turn ||
            turn.id === current.ignoredTurnId ||
            !["completed", "cancelled", "failed"].includes(turn.status))) ||
        !["running", "verifying"].includes(current.state) ||
        current.sessionId !== session.id ||
        current.completionRequested
      )
        return;
      if (session.status === "failed" || turn?.status === "failed") {
        const error = this.executor.redact(providerTurnError(turn?.error));
        await this.store.update("run", runId, {
          state: "blocked",
          error,
          remainingMs: Math.max(0, current.deadline - Date.now()),
        });
        await this.store.event(runId, `Run blocked: ${error}`);
        // The worker exits on a known failure so reconciliation removes compute.
        throw new UserError(error, 409);
      }
      if (!turn) return;
      if (
        turn.inactiveToolTurn &&
        !current.sessionRecoveryAttempted &&
        !current.toolCalls &&
        current.actions === 0 &&
        Date.now() < current.deadline
      ) {
        // Save the attempt before sending input. An uncertain send is not repeated.
        await this.store.update("run", runId, {
          sessionRecoveryAttempted: true,
        });
        await this.store.event(
          runId,
          "OpenAI rejected tool delivery before testing started. Starting one new turn in the same session; run limits are unchanged.",
        );
        await this.message(
          runId,
          session.id,
          "The previous turn failed because the tool transport had no active turn. Lux received no tool calls and performed no product operations. Continue the original assignment with the supplied tools. Do not expand scope. If the transport fails again, stop and report the blocker.",
        );
        return;
      }
      await this.store.update("run", runId, {
        state: "blocked",
        error: turn.inactiveToolTurn
          ? "OpenAI rejected tool delivery: the managed agent session has no active turn. The run is blocked."
          : "Agent ended its turn without a verified completion record.",
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
      await this.store.event(
        runId,
        "Agent needs input. No completion was inferred from an idle session.",
      );
    }
  }
  async execute(run: Run, action: PendingAction) {
    const callPhase = toolCallPhase(run, run.sessionId!);
    const previous = await this.store.call(run.id, callPhase, action.call_id);
    if (previous?.state === "started")
      throw new Error(
        "A prior tool action has an unknown result. Inspect evidence before resuming; it will not be repeated.",
      );
    let result: ToolResult;
    if (previous?.result) result = JSON.parse(previous.result) as ToolResult;
    else {
      await this.store.beginCall(run.id, callPhase, action.call_id);
      const source = `tool:${run.sessionId}:${action.call_id}`;
      const trace = traceStep(run, source, {
        type: "tool",
        name: action.name,
        status: "in_progress",
        sessionId: run.sessionId,
        turnId: action.turn_id,
        callId: action.call_id,
        parentId: spanId(`turn:${run.sessionId}:${action.turn_id}`),
        startedAt: Date.now(),
        timing: "measured",
      });
      await saveTrace(
        this.store,
        run,
        { ...trace, source: `${source}:started` },
        { tool: action.name, pending: true },
      );
      await this.store.update("run", run.id, {
        toolCalls: ((await this.store.get("run", run.id)).toolCalls || 0) + 1,
      });
      try {
        result = modelToolResult(
          await traceContext.run(trace, async () => {
            activeTrace.set(run.id, trace);
            try {
              return await this.tool(run, action.name, action.arguments);
            } finally {
              activeTrace.delete(run.id);
            }
          }),
          this.browserObservations,
        );
      } catch (error) {
        result = {
          success: false,
          error: this.executor.redact(
            error instanceof Error ? error.message : "Tool failed.",
          ),
        };
      }
      await saveTrace(
        this.store,
        run,
        {
          ...trace,
          source: `${source}:finished`,
          status: result.success ? "completed" : "failed",
          endedAt: Date.now(),
        },
        this.executor.redactRecord({
          arguments: action.arguments,
          result: result.success
            ? {
                success: true,
                output: result.output,
                imageEvidenceIds: result.imageEvidenceIds,
              }
            : result,
        }),
      );
      await this.store.finishCall(
        run.id,
        callPhase,
        action.call_id,
        result,
        this.executor.traceSecrets(run),
      );
      const activity = toolActivity(run, action.name, result);
      if (
        ["candidate", "report_finding"].includes(action.name) &&
        !result.success
      ) {
        const attempted = (
          action.name === "candidate"
            ? schemas.candidate
            : schemas.report_finding
        ).safeParse(action.arguments);
        if (attempted.success) {
          activity.message = `Finding proposal rejected: ${attempted.data.title}`;
          // Invalid references caused the tool failure. Never link them into
          // activity: the hosted store must keep its run ownership boundary.
          const saved = await this.store.forRun("evidence", run.id, false);
          activity.details!.evidenceIds = saved
            .filter((e) => attempted.data.evidenceIds.includes(e.id))
            .map((e) => e.id);
        }
      }
      const event = this.executor.redactRecord(activity);
      // Redact before shortening so a partial credential cannot escape redaction.
      if (event.message.length > 300)
        event.message = event.message.slice(0, 299) + "…";
      if (
        event.details?.description &&
        event.details.description.length > 12000
      )
        event.details.description =
          event.details.description.slice(0, 11988) + " [truncated]";
      await this.store.insert("event", event);
    }
    let current = await this.store.get("run", run.id);
    if (!["running", "verifying"].includes(current.state)) return;
    await this.api.result(run.sessionId!, action, result);
    // Candidate/verdict tools persist state first; transitions happen after the result is durable.
    current = await this.store.get("run", run.id);
    if (["stopping", "cleaning", "blocked"].includes(current.state)) return;
    if (!current.candidateId) return;
    const finding = await this.store.get("finding", current.candidateId);
    if (finding.status === "candidate") {
      if (current.phase === "explore")
        await this.store.update("run", run.id, { phase: "verify" });
      return;
    }
    await this.updateFindingCoverage(run, finding);
    const count = (await this.store.forRun("finding", run.id)).filter(
      (f) => f.status === "confirmed",
    ).length;
    if (
      finding.status === "confirmed" &&
      count >= current.snapshot.agent.maxFindings
    ) {
      await this.store.update("run", run.id, {
        completionRequested: true,
        stopReason:
          current.snapshot.agent.maxFindings === 1
            ? "First reproduced finding"
            : "Finding limit reached",
      });
    } else {
      // Finish an already-saved legacy verifier without creating another one.
      const legacy =
        current.explorerSessionId &&
        current.sessionId !== current.explorerSessionId;
      if (legacy) {
        await this.api.cancel(current.sessionId!);
        await this.message(
          run.id,
          current.explorerSessionId!,
          `Reproduction result: ${JSON.stringify(finding)}. Continue useful testing.`,
        );
      }
      const latest = await this.store.get("run", run.id);
      if (!["running", "verifying"].includes(latest.state)) return;
      await this.store.update("run", run.id, {
        phase: "explore",
        state: "running",
        ...(legacy ? { sessionId: current.explorerSessionId } : {}),
        candidateId: undefined,
      });
    }
  }

  private async savedEvidence(run: Run, id: string) {
    try {
      const evidence = await this.store.get("evidence", id);
      return evidence.runId === run.id ? evidence : undefined;
    } catch (error) {
      if (error instanceof UserError && [403, 404].includes(error.status))
        return undefined;
      throw error;
    }
  }
  async evidenceFor(run: Run, ids: string[]): Promise<Evidence[]> {
    // A long run saves hundreds of records, mostly model steps. List them only
    // for an ID that isn't a saved record's own.
    let listed: Promise<Evidence[]> | undefined;
    return Promise.all(
      ids.map(async (id) => {
        let e = await this.savedEvidence(run, id);
        if (!e) {
          const saved = await (listed ??= Promise.resolve(
            this.store.forRun("evidence", run.id, false),
          ));
          const record = saved.find(
            (item) =>
              item.kind !== "trace" && item.trace?.source === `evidence:${id}`,
          );
          ensure(
            record,
            `Evidence reference ${id} is not saved in this run. Use inspect_run to get saved evidence IDs, then retry the report or continue testing. Recent saved test evidence: ${JSON.stringify(
              recentTestEvidence(saved, 6, 2).map((e) => ({
                id: e.id,
                url: e.observation.url?.slice(0, 200),
                kind: e.kind,
                createdAt: e.createdAt,
              })),
            )}`,
          );
          e = await this.store.hydrate(record);
        }
        ensure(e.kind !== "trace", "Model trace text is not test evidence.");
        return e;
      }),
    );
  }
  async findingFailures(run: Run, finding: Finding) {
    if (!finding.assertion) return [];
    const assertion = finding.assertion;
    const evidence = await this.evidenceFor(run, finding.evidenceIds);
    return evidence.filter(
      (e) =>
        canPropose(e, assertion) &&
        e.observation.url &&
        (finding.surface.startsWith("command://")
          ? e.observation.url === finding.surface
          : sameEndpoint(
              e.observation.url,
              finding.surface,
              run.snapshot.project.origin,
            )) &&
        (!finding.method || e.action.method === finding.method) &&
        !checkAssertion(e, assertion),
    );
  }
  async updateFindingCoverage(run: Run, finding: Finding) {
    if (finding.status === "candidate") return;
    const failures = await this.findingFailures(run, finding);
    const status = ["confirmed", "duplicate"].includes(finding.status)
      ? "bug"
      : finding.status === "unresolved"
        ? "blocked"
        : "planned";
    for (const row of await this.store.forRun("coverage", run.id)) {
      if (
        !failures.some(
          (e) => e.phase === "explore" && row.evidenceIds.includes(e.id),
        )
      )
        continue;
      // A rejected second candidate must not erase an already verified defect.
      if (row.status === "bug" && status !== "bug") continue;
      const evidenceIds = [
        ...new Set([...row.evidenceIds, ...failures.map((e) => e.id)]),
      ];
      if (
        row.status !== status ||
        evidenceIds.length !== row.evidenceIds.length
      )
        await this.store.update("coverage", row.id, { status, evidenceIds });
    }
  }
  async register(
    run: Run,
    input: Omit<
      Resource,
      | "id"
      | "createdAt"
      | "updatedAt"
      | "runId"
      | "state"
      | "phase"
      | "contextId"
      | "candidateId"
    >,
  ): Promise<Resource> {
    return this.executor.registerCleanup(run, input);
  }

  async stepFix(run: Run) {
    const check = run.fixCheck!;
    const identity = this.executor.identity(
      run,
      check.steps[0]?.kind === "mcp" ? "mcp" : "fix-check",
    );
    ensure(
      !run.fixInFlight,
      "A saved action has an unknown outcome. Stop this check; it cannot safely repeat.",
      409,
    );
    ensure(
      !run.fixContext || run.fixContext === identity.id,
      "The replay identity was lost. Stop this check and start a fresh one.",
      409,
    );
    const index = run.fixIndex || 0;
    if (index < check.steps.length) {
      const step = check.steps[index]!;
      const current = await this.store.get("run", run.id);
      if (!["queued", "verifying"].includes(current.state)) return;
      run = await this.store.update("run", run.id, {
        state: "verifying",
        fixInFlight: true,
        fixContext: identity.id,
      });
      await this.store.event(
        run.id,
        `Replaying saved action ${index + 1} of ${check.steps.length}.`,
      );
      const finalStep = index === check.steps.length - 1;
      const before = finalStep
        ? (await this.store.forRun("evidence", run.id, false)).length
        : 0;
      let observed: Evidence;
      if (step.kind === "http")
        observed = await this.executor.http(
          run,
          schemas.http_request.parse(step.action),
        );
      else if (step.kind === "browser")
        observed = await this.executor.browserAction(
          run,
          schemas.browser.parse(step.action),
        );
      else if (step.kind === "computer")
        observed = await this.executor.computer(
          run,
          schemas.computer.parse(step.action),
        );
      else
        observed = await this.executor.mcp(run, schemas.mcp.parse(step.action));
      let result: Evidence | undefined;
      if (finalStep && !observed.observation.blocked?.length) {
        const records = await this.store.forRun("evidence", run.id, false);
        const end = records.findIndex((e) => e.id === observed.id);
        for (const summary of records.slice(before, end + 1).reverse()) {
          const evidence = await this.store.hydrate(summary);
          if (matchingFixEvidence(run, evidence)) {
            result = evidence;
            break;
          }
        }
      }
      await this.store.update("run", run.id, {
        fixIndex: index + 1,
        fixInFlight: false,
        ...(result ? { fixEvidenceId: result.id } : {}),
      });
      return;
    }
    const result = run.fixEvidenceId
      ? await this.store.get("evidence", run.fixEvidenceId)
      : undefined;
    ensure(
      result && matchingFixEvidence(run, result),
      "No complete matching response was recorded. The issue remains open.",
      409,
    );
    const comparison = evaluateAssertion(result, check.assertion);
    const status = comparison.passed ? "fixed" : "still_failing";
    const current = await this.store.get("run", run.id);
    if (current.state !== "verifying" || current.uncertainWrite) return;
    await this.store.update("run", run.id, {
      fixResult: {
        status,
        evidenceId: result.id,
        observedAt: result.createdAt,
        comparison,
      },
      completionRequested: true,
      stopReason:
        status === "fixed"
          ? "Saved assertion passed"
          : "Saved assertion still fails",
    });
    await this.store.event(
      run.id,
      status === "fixed"
        ? "Saved assertion passed with a fresh identity."
        : "Saved assertion still fails with a fresh identity.",
    );
  }
  async tool(run: Run, name: string, raw: unknown): Promise<unknown> {
    ensure(
      !run.fixCheck,
      "Fix checks execute only their recorded procedure.",
      403,
    );
    if (run.repair) {
      const args = repairArgs(name, raw) as {
        path: string;
        content: string;
        phase: "before" | "after";
        startLine: number;
        oldText?: string;
      };
      let workspace = this.repairWorkspaces.get(run.id);
      if (!workspace) {
        workspace = new RepairWorkspace({ id: run.id, ...run.repair });
        this.repairWorkspaces.set(run.id, workspace);
      }
      await this.store.reserveAction(run.id, false);
      if (name === "repair_read")
        return workspace.read(args.path, args.startLine);
      if (name === "repair_write") {
        await workspace.write(args.path, args.content, args.oldText);
        return { written: args.path };
      }
      if (name === "repair_check") return workspace.check(args.phase);
      ensure(
        this.publishRepair,
        "Repair publication is unavailable in this worker.",
      );
      const payload = await workspace.submission(
        raw as Parameters<RepairWorkspace["submission"]>[0],
      );
      const result = await this.publishRepair(run, payload);
      await this.store.update("run", run.id, {
        completionRequested: true,
        stopReason: `Draft PR #${result.number} created`,
      });
      return result;
    }
    if (name === "known_findings")
      return this.store.knownFindings(
        run.id,
        schemas.known_findings.parse(raw),
      );
    if (name === "read_evidence") {
      const { evidenceId } = schemas.read_evidence.parse(raw);
      return { evidence: (await this.evidenceFor(run, [evidenceId]))[0] };
    }
    if (name === "inspect_run") {
      const { evidenceIds } = schemas.inspect_run.parse(raw);
      const saved = await this.store.forRun("evidence", run.id, false);
      const selected = evidenceIds
        ? await this.evidenceFor(run, evidenceIds)
        : await Promise.all(
            recentTestEvidence(saved).map(async (e) => this.store.hydrate(e)),
          );
      return {
        candidate: run.candidateId
          ? await this.store.get("finding", run.candidateId)
          : null,
        coverage: await this.store.forRun("coverage", run.id),
        findings: await this.store.forRun("finding", run.id),
        cleanup: await this.store.forRun("resource", run.id),
        evidenceSelection: {
          savedRecords: saved.filter((e) => e.kind !== "trace").length,
          returnedRecords: selected.length,
        },
        evidence: selected.map((e) =>
          evidenceIds
            ? e
            : {
                id: e.id,
                kind: e.kind,
                phase: e.phase,
                contextId: e.contextId,
                createdAt: e.createdAt,
                action: evidenceSummary(e).action,
                observation: {
                  ...evidenceSummary(e).observation,
                  body: e.observation.body?.slice(0, 1500),
                  bodyTruncated: Boolean(
                    e.observation.bodyTruncated ||
                    (e.observation.body?.length ?? 0) > 1500,
                  ),
                },
              },
        ),
      };
    }
    if (name === "http_request") {
      const args = schemas.http_request.parse(raw);
      const resource = args.cleanup
        ? await this.register(run, args.cleanup)
        : undefined;
      const evidence = await this.executor.http(run, args);
      if (resource) {
        let body: unknown;
        try {
          body = JSON.parse(String(evidence.observation.body));
        } catch {
          body = {};
        }
        const resolve = (url: string) =>
          url.replace(
            /\{\{response\.([a-zA-Z0-9_.]+)\}\}/g,
            (_m, path: string) => {
              let value: unknown = body;
              for (const part of path.split("."))
                value =
                  value && typeof value === "object"
                    ? (value as Record<string, unknown>)[part]
                    : undefined;
              ensure(
                typeof value === "string" || typeof value === "number",
                "Cleanup identifier is absent in the response.",
              );
              return encodeURIComponent(String(value));
            },
          );
        await this.store.update("resource", resource.id, {
          url: resolve(resource.url),
          verifyUrl: resolve(resource.verifyUrl),
        });
      }
      return evidence;
    }
    if (name === "browser")
      return this.executor.browserAction(run, schemas.browser.parse(raw));
    if (name === "mcp") {
      const args = schemas.mcp.parse(raw);
      return this.executor.mcp(run, args);
    }
    if (name === "computer")
      return evidenceText(
        await this.executor.computer(run, schemas.computer.parse(raw)),
      );
    if (name === "register_cleanup")
      return await this.register(run, schemas.register_cleanup.parse(raw));
    if (name === "coverage") {
      ensure(run.phase === "explore", "Only the explorer can change coverage.");
      const args = schemas.coverage.parse(raw);
      const evidence = await this.evidenceFor(run, args.evidenceIds);
      args.evidenceIds = [...new Set(evidence.map((item) => item.id))];
      ensure(
        !["passed", "bug"].includes(args.status) || args.evidenceIds.length,
        "Terminal coverage needs evidence.",
      );
      if (args.status === "bug") {
        const verified = (await this.store.forRun("finding", run.id)).filter(
          (f) => ["confirmed", "duplicate"].includes(f.status),
        );
        const failures = (
          await Promise.all(verified.map((f) => this.findingFailures(run, f)))
        ).flat();
        ensure(
          failures.some((e) => args.evidenceIds.includes(e.id)),
          "Bug coverage needs a verified finding. Use planned with evidence for a candidate.",
        );
      }
      const existing = (await this.store.forRun("coverage", run.id)).find(
        (c) => c.key === args.key,
      );
      return existing
        ? await this.store.update("coverage", existing.id, args)
        : await this.store.insert("coverage", { ...args, runId: run.id });
    }
    if (name === "candidate" || name === "report_finding") {
      ensure(
        run.phase === "explore" && !run.candidateId,
        "Only one candidate can be verified at a time.",
      );
      const input =
        name === "report_finding"
          ? schemas.report_finding.parse(raw)
          : schemas.candidate.parse(raw);
      let args = {
        ...input,
        surface: input.surface || "",
        basis: input.basis || "Agent expectation; not independently verified.",
      };
      const evidence = await this.evidenceFor(run, args.evidenceIds);
      args.evidenceIds = [...new Set(evidence.map((e) => e.id))];
      // Area labels are useful to people, but are not endpoint addresses.
      // Derive the address from recorded observations, not an invented path.
      if (
        !args.surface ||
        !/^(\/|https?:\/\/|mcp:|command:\/\/)/.test(args.surface)
      ) {
        const observed = evidence.filter(
          (e) =>
            !args.assertion ||
            (canPropose(e, args.assertion) &&
              !checkAssertion(e, args.assertion)),
        );
        const urls = [
          ...new Set(
            observed
              .map((e) => e.observation.url)
              .filter((url): url is string => Boolean(url)),
          ),
        ];
        ensure(
          urls.length === 1,
          "Select evidence from the issue page, or supply its URL. Use inspect_run to read saved evidence and continue testing.",
        );
        args.surface = urls[0]!;
      }
      const commandSurfaces = [
        ...new Set(
          evidence
            .map((item) => item.observation.url)
            .filter(
              (url): url is string =>
                typeof url === "string" && url.startsWith("command://"),
            ),
        ),
      ];
      const commandSurface = commandSurfaces[0];
      if (
        run.snapshot.agent.software &&
        commandSurfaces.length === 1 &&
        commandSurface
      )
        args = { ...args, surface: commandSurface };
      ensure(
        args.surface.startsWith("command://")
          ? Boolean(
              run.snapshot.agent.software?.commands.some(
                (command) =>
                  softwareSurface(
                    run.snapshot.agent.software!,
                    command.program,
                    command.prefix,
                  ) === args.surface,
              ),
            )
          : args.surface.startsWith("mcp:")
            ? run.snapshot.agent.mcpTools.includes(args.surface.slice(4))
            : run.snapshot.agent.rules.some((r) =>
                r.methods.some((m) =>
                  inScope(args.surface, m, run.snapshot, true),
                ),
              ),
        "Finding is outside the test scope.",
      );
      const atSurface = evidence.filter(
        (e) =>
          e.observation.url &&
          (args.surface.startsWith("command://")
            ? e.observation.url === args.surface
            : sameEndpoint(
                String(e.observation.url),
                args.surface,
                run.snapshot.project.origin,
              )),
      );
      const assertion = args.assertion;
      const usable = atSurface.filter(
        (e) => assertion && canPropose(e, assertion),
      );
      const failures = usable.filter(
        (e) => assertion && !checkAssertion(e, assertion),
      );
      const failure = failures[0];
      ensure(
        failure,
        !atSurface.length
          ? "Selected evidence is from a different page. Use evidence from the finding page."
          : !usable.length
            ? "Selected evidence cannot support this assertion. Check the field, blocked or shortened results, and redacted page text. Inspect the relevant section if the page is redacted."
            : "Observed evidence at this surface does not violate the expected assertion.",
      );
      const method =
        typeof failure.action.method === "string"
          ? failure.action.method
          : undefined;
      const finding = await this.store.insert("finding", {
        ...args,
        method,
        runId: run.id,
        projectId: run.snapshot.project.id,
        status: "candidate",
        fingerprint: fingerprint(
          { ...args, method },
          run.snapshot.project.id,
          run.snapshot.agent.role,
        ),
      });
      await this.store.update("run", run.id, {
        candidateId: finding.id,
      });
      return finding;
    }
    if (name === "verdict") {
      const result = await this.store.finalizeFinding(
        run.id,
        schemas.verdict.parse(raw),
      );
      if (!("reviewRequired" in result))
        await this.updateFindingCoverage(run, result);
      return result;
    }
    if (name === "finish") {
      ensure(run.phase === "explore", "Verifier must give a verdict.");
      const args = schemas.finish.parse(raw);
      ensure(
        !(await this.store.forRun("finding", run.id)).some((f) =>
          ["candidate", "unresolved"].includes(f.status),
        ),
        "Findings still need verification.",
      );
      await this.store.update("run", run.id, {
        completionRequested: true,
        stopReason: "Agent finished testing",
      });
      await this.store.event(run.id, args.summary);
      return { message: "Testing finished. Cleanup will be verified." };
    }
    if (name === "report_blocker") {
      const args = schemas.report_blocker.parse(raw);
      await this.store.update("run", run.id, {
        state: "pausing",
        error: args.reason,
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
      await this.store.event(run.id, args.reason);
      return { message: "Pause requested." };
    }
    throw new Error("Unknown tool.");
  }
  async cleanup(run: Run) {
    if (run.sessionCreating) {
      ensure(
        run.sessionAttempt,
        "Session creation needs manual reconciliation.",
      );
      const recovered = await this.api.findAttempt(
        run.sessionAttempt,
        Date.parse(run.createdAt),
      );
      ensure(
        recovered,
        "The session creation result is still unknown. Retry Stop after the provider records the session.",
      );
      await this.store.update("run", run.id, {
        sessionId: recovered.id,
        sessionCreating: false,
      });
      run = await this.store.get("run", run.id);
    }
    if (run.sessionId) await this.api.cancel(run.sessionId);
    await this.store.update("run", run.id, { state: "cleaning" });
    let failed = false;
    for (const resource of (await this.store.forRun("resource", run.id)).filter(
      (r) => r.state !== "complete",
    )) {
      try {
        const cleanupRun = {
          ...run,
          phase: resource.phase,
          candidateId: resource.candidateId,
        };
        ensure(
          this.executor.identity(cleanupRun, resource.identity).id ===
            resource.contextId,
          "The original test identity was lost. Verify cleanup with the original credentials; a fresh identity cannot prove absence.",
        );
        ensure(
          !resource.url.includes("{{"),
          "Cleanup needs a resolved resource identifier.",
        );
        const before = await this.executor.http(
          cleanupRun,
          {
            url: resource.verifyUrl,
            method: "GET",
            identity: resource.identity,
          },
          true,
        );
        if (before.observation.status !== resource.absentStatus) {
          ensure(
            resource.state !== "failed",
            "Prior cleanup outcome is uncertain. Reconcile before repeating a write.",
          );
          await this.store.update("resource", resource.id, {
            state: "failed",
            error: "Cleanup started; result is not yet verified.",
          });
          await this.executor.http(
            cleanupRun,
            {
              url: resource.url,
              method: resource.method,
              body: resource.body,
              identity: resource.identity,
            },
            true,
          );
          const after = await this.executor.http(
            cleanupRun,
            {
              url: resource.verifyUrl,
              method: "GET",
              identity: resource.identity,
            },
            true,
          );
          ensure(
            after.observation.status === resource.absentStatus,
            "Resource absence was not confirmed.",
          );
        }
        await this.store.update("resource", resource.id, {
          state: "complete",
          error: undefined,
        });
      } catch (error) {
        failed = true;
        await this.store.update("resource", resource.id, {
          state: "failed",
          error: this.executor.redact(
            error instanceof Error ? error.message : "Cleanup failed.",
          ),
        });
      }
    }
    if (failed) {
      await this.store.update("run", run.id, {
        state: "blocked",
        error:
          "Cleanup needs attention. Inspect remaining resources before retrying Stop.",
      });
      return;
    }
    await this.executor.closeRun(run.id);
    await this.closeRepair(run.id);
    await this.store.update("run", run.id, {
      state: run.completionRequested ? "completed" : "stopped",
      error: run.uncertainWrite
        ? "An external write had an unknown result. Review its evidence before another run."
        : undefined,
    });
    await this.store.event(
      run.id,
      "Run ended. Registered resource cleanup is complete.",
    );
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
    // Leave the lease until in-flight actions settle, then allow restart to reconcile.
    while (this.busy.size)
      await new Promise((resolve) => setTimeout(resolve, 100));
    await this.executor.close();
    await Promise.all(
      [...this.repairWorkspaces.keys()].map((id) => this.closeRepair(id)),
    );
    await this.store.release(this.owner);
  }
}
