import { matchesRunHistory } from "../../src/run-history.ts";
import { regressionOutcome } from "../../src/regression-result.ts";
import {
  findingTagsSchema,
  hasFindingTag,
  normalizeFindingTags,
  sameFindingTags,
} from "../../src/finding-tags.ts";
import { centsText } from "../../src/pricing.ts";
import type {
  Agent,
  Finding,
  Project,
  Run,
  UsageLedger,
} from "../../src/domain.ts";
import { displayActivity } from "../../src/activity.ts";
import { sortAgents } from "../../src/agent-order.ts";
import { findingQueueQuerySchema } from "../../src/finding-query.ts";
import { findingDateBounds } from "../../src/finding-dates.ts";
import { isFindingSnoozed } from "../../src/finding-snooze-status.ts";
import { findingVerificationLabel } from "../../src/finding-reading.ts";
import { workflowSchema } from "../../src/finding-workflow.ts";
import {
  summarizeWorkspace,
  workspaceSummaryQuerySchema,
} from "../../src/workspace-summary.ts";
import {
  findingFixRequestStatus,
  fixRequestStatus,
} from "../../src/fix-request-status.ts";
import { initialScheduleTime } from "../../src/schedule.ts";
import { siteOrigins } from "../../src/site.ts";
import { verificationSettingsSchema } from "../../src/verification-settings.ts";
import {
  MODELS,
  MODEL_IDS,
  currentModel,
  modelProvider,
} from "../../src/models.ts";
import { runFinished } from "../../src/run-transitions.ts";
import { runLogPage } from "../../src/run-logs.ts";
import { newBugFinding, repeatBugFinding } from "../../src/bug-suggestions.ts";
import { statusRun } from "../../src/agent-status.ts";
import {
  agentRecord,
  ago,
  owner,
  position,
  repairDefaults,
  randomId,
  track,
  uid,
  type Db,
  type DemoEvidence,
  type Webhook,
} from "./demo-store.ts";
import {
  messageScript,
  newRun,
  pauseScript,
  resumeScript,
  startFixCheck,
  startScript,
  stopScript,
  event,
  type RunHooks,
} from "./demo-runs.ts";
import { screenshotSvg, type DemoPage } from "./demo-pages.ts";
import { ACTIVE, demoUsage } from "./demo-usage.ts";
import type { RepairSettings } from "../../src/repair-plan.ts";
import { personalProfileInput } from "../../src/workspace-inputs.ts";
import {
  DEFAULT_AGENT_NAME,
  DEFAULT_TEST,
  INVESTIGATION_TASK,
} from "../../src/test-defaults.ts";
import {
  projectRepository,
  editedAgent,
  repositoryAgent,
  repositoryAt,
  repositoryUrl,
  sameProjectOrigin,
} from "../../src/repository-address.ts";

// The demo's stand-in for the hosted API. It answers the same routes
// with the same shapes, from memory. Nothing here reaches a network.

export class DemoError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
const ensure: (
  condition: unknown,
  message: string,
  status?: number,
) => asserts condition = (condition, message, status = 400) => {
  if (!condition) throw new DemoError(message, status);
};

export type Reply =
  | { kind: "json"; status: number; body: unknown; filename?: string }
  | { kind: "svg"; svg: string }
  | {
      kind: "text";
      status: number;
      body: string;
      type: string;
      filename?: string;
    };
const json = (body: unknown, status = 200): Reply => ({
  kind: "json",
  status,
  body,
});

const userId = owner;

export function createServer(db: Db, onChange: () => void) {
  const hooks: RunHooks = {
    changed: onChange,
    completed: (run) => completed(run),
  };
  const bump = () => {
    db.revision += 1;
    onChange();
  };
  const find = <T extends { id: string }>(
    items: T[],
    id: string,
    label: string,
  ) => {
    const item = items.find((value) => value.id === id);
    ensure(item, `${label} not found.`, 404);
    return item;
  };
  const project = (id: string) => find(db.projects, id, "Project");
  const agent = (id: string) => find(db.agents, id, "Agent");
  const run = (id: string) => find(db.runs, id, "Run");
  const finding = (id: string) => find(db.findings, id, "Finding");

  // Fix-check outcomes become finding resolutions, as on the server.
  const closedStates = () =>
    db.workflow
      .filter((item) => item.category !== "open")
      .map((item) => item.key);
  const resolution = (item: Finding): Finding => {
    const root = item.duplicateOf || item.id;
    const check = db.runs
      .filter((value) => value.fixCheck?.findingId === root && value.fixResult)
      .at(-1);
    if (!check?.fixResult) return item;
    return {
      ...item,
      resolution:
        check.fixResult.status === "fixed" ? "fixed" : "still_failing",
      fixRunId: check.id,
      ...(check.fixResult.status === "fixed"
        ? { fixedAt: check.completedAt }
        : {}),
    };
  };
  const present = (item: Finding) => {
    const resolved = resolution(item);
    const { readBy, ...visible } = resolved;
    return {
      ...visible,
      verificationStatus: findingVerificationLabel(resolved),
      ...(readBy?.[userId] ? { readAt: readBy[userId] } : {}),
    };
  };
  const newBugCount = (runId: string) =>
    db.findings.filter((item) => item.runId === runId && newBugFinding(item))
      .length;
  const repeatBugCount = (runId: string) =>
    db.findings.filter((item) => item.runId === runId && repeatBugFinding(item))
      .length;
  const runFindingTitle = (item: Run) => {
    const id =
      item.repair?.findingId ??
      item.nativeCheck?.findingId ??
      item.fixCheck?.findingId;
    return id
      ? db.findings.find((finding) => finding.id === id)?.title
      : undefined;
  };
  const runSummary = (item: Run) => ({
    id: item.id,
    agentId: item.agentId,
    state: item.state,
    stopReason: item.stopReason,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    actions: item.actions,
    projectId: item.snapshot.project.id,
    agentName: item.snapshot.agent.name,
    completedAt: item.completedAt,
    projectName: item.snapshot.project.name,
    uncertainWrite: item.uncertainWrite,
    regressionResult:
      item.snapshot.agent.nativeRegression || item.snapshot.agent.regression
        ? regressionOutcome(item)
        : undefined,
    fixCheck: item.nativeCheck || item.fixCheck,
    fixResult: item.fixResult,
    repairFindingId: item.repair?.findingId,
    findingTitle: runFindingTitle(item),
    repairResult: item.repairResult,
    newBugs: newBugCount(item.id),
    repeatBugs: repeatBugCount(item.id),
  });
  const findingSummary = (item: Finding) => {
    const resolved = resolution(item);
    return {
      id: item.id,
      runId: item.runId,
      projectId: item.projectId,
      title: item.title,
      surface: item.surface,
      status: item.status,
      createdAt: item.createdAt,
      observedAt: item.observedAt,
      verifiedAt: item.verifiedAt,
      duplicateOf: item.duplicateOf,
      duplicateReason: item.duplicateReason,
      regressionOf: item.regressionOf,
      resolution: resolved.resolution,
      fixRunId: resolved.fixRunId,
      fixedAt: resolved.fixedAt,
      newBug: newBugFinding(item),
    };
  };
  const newest = <T extends { id: string }>(items: T[]) =>
    [...items].sort((a, b) => position(db, b.id) - position(db, a.id));

  function usage(): UsageLedger {
    return demoUsage(db.runs, db.limits);
  }

  function keyStatus(provider: "openai" | "anthropic" | "google") {
    const key = db.providerKeys.find((item) => item.provider === provider);
    return {
      configured: Boolean(key),
      validated: Boolean(key),
      updatedAt: key?.updatedAt ?? null,
    };
  }
  function catalog() {
    return {
      keys: db.providerKeys.map((key) => ({
        provider: key.provider,
        id: key.id,
        name: key.name,
        configured: true,
        validated: true,
        updatedAt: key.updatedAt,
        isDefault: db.defaultKeys[key.provider] === key.id,
      })),
    };
  }
  function state() {
    const openai = keyStatus("openai");
    const savedCredentials: Record<string, string[]> = {};
    for (const item of db.projects) {
      const names = [
        ...(db.logins[item.id] ? ["login"] : []),
        ...(db.credentials[item.id] ?? []),
      ];
      if (names.length) savedCredentials[item.id] = names;
    }
    const runs = newest(db.runs);
    return {
      revision: String(db.revision),
      csrf: "demo",
      model: db.launchDefaults.model,
      defaultModel: db.launchDefaults.model,
      prepaid: false,
      keyPresent: openai.configured,
      openaiKey: openai,
      billingKeys: catalog().keys,
      providerKeys: {
        openai,
        anthropic: keyStatus("anthropic"),
        google: keyStatus("google"),
      },
      hosted: true,
      operator: false,
      localTargets: false,
      availableExecutions: ["openai_hosted"],
      ready: true,
      projects: newest(db.projects),
      agents: newest(db.agents),
      runs: runs.slice(0, 80).map(runSummary),
      findings: newest(db.findings).slice(0, 100).map(findingSummary),
      bounded: true,
      history: {
        project: null,
        agent: null,
        run: runs.length > 80 ? cursor(80) : null,
        finding: db.findings.length > 100 ? cursor(100) : null,
      },
      savedCredentials,
      usage: usage(),
    };
  }
  const cursor = (offset: number) => btoa(JSON.stringify({ offset }));
  const offsetOf = (value: unknown) => {
    if (typeof value !== "string") return 0;
    try {
      return Number(JSON.parse(atob(value)).offset) || 0;
    } catch {
      return 0;
    }
  };

  function history(input: Record<string, unknown>) {
    const kind = String(input.kind);
    const pageSize = Math.min(100, Number(input.pageSize) || 50);
    const offset = offsetOf(input.cursor);
    const search = String(input.search ?? "")
      .trim()
      .toLowerCase();
    const matches = (value: unknown) =>
      !search || JSON.stringify(value).toLowerCase().includes(search);
    let items: unknown[] = [];
    if (kind === "run")
      items = newest(db.runs)
        .filter(
          (item) =>
            (!input.projectId ||
              item.snapshot.project.id === input.projectId) &&
            (!input.agentId || item.agentId === input.agentId) &&
            (!input.activeOnly || ACTIVE.includes(item.state)) &&
            matches([
              search.length >= 8 ? item.id : "",
              item.state,
              item.stopReason,
              item.snapshot.agent.name,
              runFindingTitle(item),
            ]),
        )
        .map(runSummary)
        .filter((run) => matchesRunHistory(run, input));
    if (kind === "finding")
      items = newest(db.findings)
        .filter(
          (item) =>
            (!input.projectId || item.projectId === input.projectId) &&
            (!input.rootId ||
              item.id === input.rootId ||
              item.duplicateOf === input.rootId) &&
            (!input.rootsOnly || !item.duplicateOf) &&
            (!input.status || item.status === input.status) &&
            matches([item.id, item.title, item.surface]),
        )
        .map(findingSummary);
    if (kind === "project")
      items = newest(db.projects)
        .filter(
          (item) =>
            (!input.projectId || item.id === input.projectId) &&
            matches([item.name, item.origin]),
        )
        .map((item) => ({
          ...item,
          credentialNames: [
            ...(db.logins[item.id] ? ["login"] : []),
            ...(db.credentials[item.id] ?? []),
          ],
        }));
    if (kind === "agent") {
      const status =
        (input.agentStatus as "active" | "archived" | "all") ?? "all";
      const sorted = input.agentSort
        ? sortAgents(db.agents, input.agentSort as "custom", status)
        : newest(db.agents).filter(
            (item) =>
              status === "all" ||
              Boolean(item.archivedAt) === (status === "archived"),
          );
      const active = sortAgents(db.agents, "custom", "active");
      items = sorted
        .filter(
          (item) =>
            (!input.projectId || item.projectId === input.projectId) &&
            (!input.name ||
              item.name.toLowerCase() === String(input.name).toLowerCase()) &&
            matches([item.id, item.name, item.task]),
        )
        .map((item) => {
          const latest = newest(db.runs).find(
            (value) => value.agentId === item.id && statusRun(value),
          );
          const owned = project(item.projectId);
          return {
            ...item,
            projectName: owned.name,
            projectOrigin: owned.origin,
            ...(latest ? { latestRun: runSummary(latest) } : {}),
            canMoveUp: !item.archivedAt && active[0]?.id !== item.id,
            canMoveDown: !item.archivedAt && active.at(-1)?.id !== item.id,
          };
        });
    }
    const page = items.slice(offset, offset + pageSize);
    return {
      items: page,
      nextCursor:
        offset + pageSize < items.length ? cursor(offset + pageSize) : null,
      previousCursor:
        offset > 0 ? cursor(Math.max(0, offset - pageSize)) : null,
    };
  }

  function queue(raw: Record<string, unknown>) {
    for (const item of db.findings) settleFix(item);
    const { workspaceOwner: _owner, ...input } = raw;
    const query = findingQueueQuerySchema.parse(input);
    const closed = new Set(
      db.workflow
        .filter((item) => item.category !== "open")
        .map((item) => item.key),
    );
    const origins = query.site ? siteOrigins(query.site) : null;
    const dates = findingDateBounds(query, new Date());
    const priorityRank = { urgent: 0, high: 1, normal: 2, low: 3 };
    const severityRank = { critical: 0, high: 1, medium: 2, low: 3 };
    const actionable = (item: Finding, reviewed: boolean) =>
      ["confirmed", "suspected"].includes(item.status) &&
      Boolean(item.impact?.trim()) &&
      Boolean(item.suggestedFix?.trim()) &&
      item.evidenceIds.length > 0 &&
      (reviewed || resolution(item).resolution !== "fixed");
    const items = db.findings
      .filter((item) => {
        const state = item.queueState || "triage";
        if (item.status === "duplicate") return false;
        if (query.projectId && item.projectId !== query.projectId) return false;
        if (query.projectIds && !query.projectIds.includes(item.projectId))
          return false;
        if (
          query.search &&
          !`${item.title} ${item.surface} ${item.actual} ${item.code ?? ""} ${(item.tags ?? []).join(" ")}`
            .toLowerCase()
            .includes(query.search.toLowerCase())
        )
          return false;
        if (query.state && state !== query.state) return false;
        if (query.priority && (item.priority || "normal") !== query.priority)
          return false;
        if (query.severity && item.severity !== query.severity) return false;
        if (query.tag && !hasFindingTag(item.tags, query.tag)) return false;
        if (query.assignedToMe && item.assigneeId !== userId) return false;
        if (
          query.assigneeId !== undefined &&
          (item.assigneeId || "") !== query.assigneeId
        )
          return false;
        if (!(query.feedStatus || query.includeClosed) && closed.has(state))
          return false;
        if (
          query.actionableOnly &&
          !actionable(item, query.feedStatus === "reviewed")
        )
          return false;
        if (
          query.feedStatus === "reviewed" &&
          !(closed.has(state) || resolution(item).resolution === "fixed")
        )
          return false;
        if (query.feedStatus === "needs_review" && closed.has(state))
          return false;
        if (query.unreadOnly && item.readBy?.[userId]) return false;
        if (origins && !origins.includes(project(item.projectId).origin))
          return false;
        if (
          query.snooze !== "all" &&
          isFindingSnoozed(item) !== (query.snooze === "snoozed")
        )
          return false;
        if (
          dates.from &&
          item.createdAt < new Date(`${dates.from}T00:00:00`).toISOString()
        )
          return false;
        if (
          dates.to &&
          item.createdAt >= new Date(`${dates.to}T24:00:00`).toISOString()
        )
          return false;
        return true;
      })
      .sort((a, b) => {
        const created = b.createdAt.localeCompare(a.createdAt);
        if (query.sort === "newest") return created;
        if (query.sort === "oldest") return -created;
        if (query.sort === "severity")
          return severityRank[a.severity] - severityRank[b.severity] || created;
        const priority =
          priorityRank[a.priority || "normal"] -
          priorityRank[b.priority || "normal"];
        if (query.sort === "priority") return priority || created;
        return query.feedStatus
          ? created
          : priority ||
              (b.updatedAt || b.createdAt).localeCompare(
                a.updatedAt || a.createdAt,
              );
      });
    const page = items.slice(
      (query.page - 1) * query.pageSize,
      query.page * query.pageSize,
    );
    const waiting = db.findings.filter(
      (item) =>
        item.status !== "duplicate" &&
        !closed.has(item.queueState || "triage") &&
        !isFindingSnoozed(item),
    );
    return {
      items: page.map((item) => ({
        ...present(item),
        hasRecording: false,
        projectName: project(item.projectId).name,
        observationCount: db.findings.filter(
          (value) => (value.duplicateOf || value.id) === item.id,
        ).length,
        priority: item.priority || "normal",
        queueState: item.queueState || "triage",
      })),
      page: query.page,
      pageSize: query.pageSize,
      total: items.length,
      unread: items.filter((item) => !item.readBy?.[userId]).length,
      openCount: waiting.length,
      workflow: db.workflow,
      projects: newest(db.projects).map(({ id, name, origin }) => ({
        id,
        name,
        origin,
        openCount: waiting.filter((item) => item.projectId === id).length,
      })),
      tags: normalizeFindingTags(db.findings.flatMap((item) => item.tags || []))
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .slice(0, 200),
    };
  }

  function updateQueue(id: string, input: Record<string, unknown>) {
    const item = finding(id);
    const resolved = resolution(item);
    const current =
      db.workflow.find(
        (state) => state.key === (item.queueState || "triage"),
      ) ?? db.workflow[0]!;
    const next = input.state
      ? db.workflow.find((state) => state.key === input.state)
      : current;
    ensure(next, "This state is not in the finding workflow.");
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    ensure(
      !(
        current.category !== "open" &&
        next.key !== current.key &&
        next.category !== "open"
      ),
      "Reopen a closed finding before you move it to another closed state.",
      409,
    );
    if (next.category === "canceled" && next.key !== current.key)
      ensure(
        reason,
        "Add a reason before you close this finding as invalid or duplicate.",
      );
    if (next.category === "done" && next.key !== current.key)
      ensure(
        resolved.resolution === "fixed",
        "Run a successful fix check before you move this finding to a done state.",
        409,
      );
    if (next.category === "open" && current.category !== "open")
      ensure(reason, "Add a reason before you reopen this finding.");
    const changes: Partial<Finding> = {};
    if ("snoozedUntil" in input)
      changes.snoozedUntil = (input.snoozedUntil as string | null) || undefined;
    if (input.state) {
      changes.queueState = next.key;
      changes.closeReason = next.category === "open" ? undefined : reason;
    }
    if (input.priority)
      changes.priority = input.priority as Finding["priority"];
    if (input.assigneeId !== undefined) {
      const assignee = input.assigneeId as string | null;
      ensure(
        !assignee ||
          assignee === userId ||
          db.team.members.some((member) => member.userId === assignee),
        "Assign the finding to the workspace owner or a team member.",
      );
      changes.assigneeId = assignee || undefined;
    }
    if (input.tags !== undefined) {
      const tags = findingTagsSchema.parse(input.tags);
      if (!sameFindingTags(tags, item.tags))
        changes.tags = tags.length ? tags : undefined;
    }
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(changes)) {
      const before = item[key as keyof Finding];
      if (key !== "tags" && before === value) continue;
      db.activity.unshift({
        id: uid(),
        findingId: id,
        actorUserId: userId,
        actor: "Workspace owner",
        kind: key === "queueState" ? "state" : key,
        fromValue: before ?? null,
        toValue: value ?? null,
        reason: reason || undefined,
        createdAt: now,
      });
    }
    Object.assign(item, changes, { updatedAt: now });
    bump();
    return item;
  }

  // Mirrors settleFixRequest: a finished check settles the request, and a
  // confirmed fix moves the finding to the first done state.
  function settleFix(item: Finding) {
    const request = item.fixRequest;
    if (!request || request.settledAt) return;
    const status = fixRequestStatus(request, db.runs, item.id);
    if (status.state === "waiting_for_deploy" || status.state === "checking")
      return;
    const done = db.workflow.find((state) => state.category === "done");
    const current = db.workflow.find(
      (state) => state.key === (item.queueState || "triage"),
    );
    if (status.state === "passed" && done && current?.category === "open") {
      db.activity.unshift({
        id: uid(),
        findingId: item.id,
        actorUserId: "lux",
        actor: "Lux",
        kind: "state",
        fromValue: current.key,
        toValue: done.key,
        createdAt: status.checkedAt,
      });
      item.queueState = done.key;
    }
    item.fixRequest = {
      ...request,
      settledAt: status.checkedAt,
      outcome: status.state,
      runId: status.runId,
    };
  }
  function markFixed(id: string, checkNow: boolean) {
    const item = finding(id);
    const current = db.workflow.find(
      (state) => state.key === (item.queueState || "triage"),
    );
    ensure(
      !item.duplicateOf,
      "Mark the original finding fixed instead of this duplicate.",
      409,
    );
    ensure(
      current?.category === "open",
      "Reopen this finding before you mark it fixed.",
      409,
    );
    if (!item.fixRequest?.requestedAt || item.fixRequest.settledAt) {
      item.fixRequest = {
        requestedAt: new Date().toISOString(),
        requestedBy: userId,
      };
      db.activity.unshift({
        id: uid(),
        findingId: id,
        actorUserId: userId,
        actor: "Workspace owner",
        kind: "fix_requested",
        fromValue: null,
        toValue: null,
        createdAt: item.fixRequest.requestedAt,
      });
    }
    if (checkNow) {
      ensure(
        fixRequestStatus(item.fixRequest, db.runs, id).state !== "checking",
        "A fix check is already running.",
        409,
      );
      verify(id);
    }
    bump();
    return { finding: item };
  }
  function queueDetail(id: string) {
    const item = finding(id);
    settleFix(item);
    const related = db.findings.filter(
      (value) =>
        value.projectId === item.projectId &&
        ["confirmed", "suspected", "duplicate"].includes(value.status),
    );
    return {
      workspaceOwner: owner,
      canVerify: true,
      finding: {
        ...present(item),
        projectName: project(item.projectId).name,
        priority: item.priority || "normal",
        queueState: item.queueState || "triage",
      },
      groupingFindings: related.slice(0, 100).map((value) => ({
        id: value.id,
        projectId: value.projectId,
        status: value.status,
        title: value.title,
        surface: value.surface,
        createdAt: value.createdAt,
        observedAt: value.observedAt,
        duplicateOf: value.duplicateOf,
        regressionOf: value.regressionOf,
        duplicateReason: value.duplicateReason,
      })),
      activity: db.activity.filter((value) => value.findingId === id),
      workflow: db.workflow,
      fixStatus: item.fixRequest
        ? findingFixRequestStatus(item.fixRequest, db.runs, item.id)
        : undefined,
      fixDeploys: false,
    };
  }

  function evidenceFor(runId: string) {
    return db.evidence.filter((item) => item.runId === runId);
  }
  function summary(item: DemoEvidence) {
    const { page: _page, ...rest } = item;
    return rest;
  }

  function cost(item: Run) {
    const actions = item.actions;
    const input = 18_000 + actions * 9_500;
    const cached = Math.round(input * 0.62);
    const output = 1_200 + actions * 640;
    const modelMicros = Math.round(input * 1.25 + output * 10 - cached * 1.1);
    const minutes = Math.max(1, Math.round(actions / 4));
    const workerMicros = minutes * 1_400;
    const finished = runFinished(item);
    return {
      currency: "USD" as const,
      status: finished ? ("estimated" as const) : ("pending" as const),
      model: { estimatedMicros: modelMicros, payer: "customer" as const },
      worker: {
        estimatedMicros: workerMicros,
        payer: "lux" as const,
        chargedMinutes: minutes,
      },
      sandbox: { estimatedMicros: minutes * 2_000, payer: "customer" as const },
      totalEstimatedMicros: modelMicros + workerMicros + minutes * 2_000,
      tokens: { input, cachedInput: cached, output },
      modelUsage: [
        {
          sessionId: item.explorerSessionId || `sess_${item.id.slice(-8)}`,
          turnId: null,
          phase: "explore",
          model: item.model || db.launchDefaults.model,
          state: finished ? "completed" : "running",
          tokens: {
            input,
            cachedInput: cached,
            output,
            reasoning: Math.round(output * 0.4),
          },
          estimatedMicros: modelMicros,
          priceVersion: "2026-11",
        },
      ],
      workerAttempts: [
        {
          attemptId: `att_${item.id.slice(-8)}`,
          machineId: `m_${item.id.slice(-6)}`,
          startedAt: item.createdAt,
          stoppedAt: finished
            ? item.completedAt || item.updatedAt || null
            : null,
          region: "iad",
          size: "shared-cpu-2x",
          priceVersion: "2026-11",
          nanosPerSecond: 23_333,
          estimatedMicros: workerMicros,
          chargedMinutes: minutes,
        },
      ],
      unknown: [],
      meteringUnknown: false,
      budgetMicros: item.snapshot.agent.maxCostCents * 10_000,
      budgetKind: "projected" as const,
    };
  }

  function diagnostics(item: Run) {
    const evidence = evidenceFor(item.id);
    const findings = db.findings.filter((value) => value.runId === item.id);
    const finished = runFinished(item);
    const timeline: { stage: string; at: string; evidenceId?: string }[] = [
      { stage: "queued", at: item.createdAt },
    ];
    const first = evidence[0];
    if (first) {
      timeline.push({ stage: "worker_started", at: item.createdAt });
      timeline.push({ stage: "agent_started", at: first.createdAt });
      timeline.push({
        stage: "evidence_saved",
        at: first.createdAt,
        evidenceId: first.id,
      });
    }
    const verify = evidence.find((value) => value.phase === "verify");
    if (verify)
      timeline.push({
        stage: "verification_started",
        at: verify.createdAt,
        evidenceId: verify.id,
      });
    if (item.completedAt) {
      timeline.push({ stage: "run_ended", at: item.completedAt });
      timeline.push({ stage: "worker_stopped", at: item.completedAt });
    }
    const estimate = cost(item);
    return {
      runId: item.id,
      traceId: item.id.replaceAll("-", ""),
      state: item.state,
      phase: item.phase,
      issues: [],
      timeline,
      worker: {
        state: finished ? "retired" : "active",
        error: null,
        attemptId: `att_${item.id.slice(-8)}`,
        machineId: `m_${item.id.slice(-6)}`,
        heartbeatAt: finished ? null : new Date().toISOString(),
        heartbeatAgeMs: finished ? null : 900,
        expiresAt: new Date(item.deadline + 10 * 60_000).toISOString(),
      },
      sessions: {
        total:
          (item.explorerSessionId ? 1 : 0) + item.verifierSessionIds.length,
        open: finished ? 0 : 1,
        creationUncertain: false,
      },
      cleanup: {
        state: finished ? ("confirmed" as const) : ("pending" as const),
        workerPending: !finished,
        openSessions: finished ? 0 : 1,
        pendingResources: 0,
        failedResources: 0,
      },
      outcome: {
        confirmedFindings: findings.filter(
          (value) => value.status === "confirmed",
        ).length,
        suspectedFindings: findings.filter(
          (value) => value.status === "suspected",
        ).length,
      },
      cost: {
        currency: estimate.currency,
        status: estimate.status,
        estimatedMicros: estimate.totalEstimatedMicros,
        budgetMicros: estimate.budgetMicros,
        tokens: estimate.tokens,
        unknown: estimate.unknown,
      },
      links: {
        run: `/api/v1/runs/${item.id}`,
        trace: `/api/v1/runs/${item.id}/trace`,
        cost: `/api/v1/runs/${item.id}/cost`,
        export: `/api/v1/runs/${item.id}/export`,
      },
    };
  }

  function runRevision(item: Run) {
    return JSON.stringify({
      state: item.state,
      updated: item.updatedAt,
      revision: db.revision,
    });
  }
  function runDetail(item: Run) {
    const evidence = evidenceFor(item.id);
    const finished = runFinished(item);
    return {
      worker: {
        state: finished ? "retired" : "active",
        error: null,
        expires_at: new Date(item.deadline + 10 * 60_000).toISOString(),
        heartbeat_at: finished ? null : new Date().toISOString(),
      },
      sessionsStarted:
        (item.explorerSessionId ? 1 : 0) + item.verifierSessionIds.length,
      cost: cost(item),
      threadUrl: null,
      diagnostics: diagnostics(item),
      evidenceExpired: false,
      run: item,
      events: displayActivity(
        db.events.filter((value) => value.runId === item.id),
        evidence,
      ),
      evidence: evidence.map(summary),
      findings: db.findings
        .filter((value) => value.runId === item.id)
        .map(resolution),
      coverage: db.coverage.filter((value) => value.runId === item.id),
      resources: db.resources.filter((value) => value.runId === item.id),
    };
  }

  function preflight(id: string, input: Record<string, unknown>) {
    const item = agent(id);
    const provider = modelProvider(item.model);
    const keys = catalog().keys.filter((key) => key.provider === provider);
    const selected =
      keys.find(
        (key) => key.id === (input.providerKeyId || item.providerKeyId),
      ) ??
      keys.find((key) => key.isDefault) ??
      keys[0];
    const ledger = usage();
    const active = db.runs.filter((value) =>
      ACTIVE.includes(value.state),
    ).length;
    const checks = [
      {
        label: "Billing key",
        status: selected ? ("pass" as const) : ("fail" as const),
        detail: selected
          ? `${MODELS[item.model!]?.name ?? item.model} runs bill to ${selected.name}.`
          : `Save a ${provider === "openai" ? "OpenAI" : provider === "anthropic" ? "Anthropic" : "Google"} key to run this model.`,
      },
      {
        label: "Concurrent runs",
        status:
          active < db.limits.concurrent_runs
            ? ("pass" as const)
            : ("fail" as const),
        detail:
          active < db.limits.concurrent_runs
            ? `${active} of ${db.limits.concurrent_runs} runs in use.`
            : `All ${db.limits.concurrent_runs} concurrent runs are in use. Stop a run or wait for one to finish.`,
      },
      {
        label: "Account allowance",
        status:
          ledger.remainingCents >= item.maxCostCents
            ? ("pass" as const)
            : ("fail" as const),
        detail: `${centsText(ledger.remainingCents)} of your monthly spending limit remains.`,
      },
    ];
    const savedKey = selected
      ? db.providerKeys.find((key) => key.id === selected.id)
      : undefined;
    return {
      ...(selected && savedKey
        ? {
            billingAccount: {
              id: selected.id,
              revision: savedKey.revision,
              name: selected.name,
              provider,
              keys,
            },
          }
        : {}),
      model: item.model,
      ready: checks.every((check) => check.status !== "fail"),
      checks,
      reservation: {
        cents: item.maxCostCents,
        maxCostCents: item.maxCostCents,
        remainingAfterRun: Math.max(
          0,
          ledger.remainingCents - item.maxCostCents,
        ),
      },
    };
  }

  function startRun(id: string) {
    const item = agent(id);
    ensure(!item.archivedAt, "Restore this agent before starting it.", 409);
    const verdict = preflight(id, {});
    const failed = verdict.checks.find((check) => check.status === "fail");
    ensure(!failed, failed?.detail ?? "", 409);
    const created = newRun(db, item, {
      providerKeyId: verdict.billingAccount?.id,
      providerKeyName: verdict.billingAccount?.name,
    });
    startScript(db, created, hooks);
    bump();
    return created;
  }

  // Verification and fixes follow a finished run, as hosted settings do.
  function completed(done: Run) {
    if (done.fixCheck) {
      const root = finding(done.fixCheck.findingId);
      if (
        done.fixResult?.status === "still_failing" &&
        !root.verificationRunId
      ) {
        root.verificationRunId = done.id;
        root.updatedAt = new Date().toISOString();
      }
      return;
    }
    if (done.repair) {
      const plan = done.repair;
      const number = 40 + db.reviews.length + 1;
      done.repairResult = {
        number,
        url: `https://github.com/${plan.repository}/pull/${number}`,
        commit: randomId().replaceAll("-", "").slice(0, 40).padEnd(40, "0"),
        state: "review",
      };
      db.reviews.push({
        number,
        repository: plan.repository,
        title: plan.title,
        findingId: plan.findingId,
        branch: plan.branch,
        createdAt: new Date().toISOString(),
      });
      return;
    }
    const fixes = db.repairs[done.snapshot.project.id];
    if (fixes?.enabled)
      for (const item of db.findings)
        if (item.runId === done.id && item.status === "confirmed")
          window.setTimeout(() => repair(item.id, {}), 600);
    const settings = db.verification[done.snapshot.project.id];
    if (!settings?.enabled) return;
    for (const item of db.findings)
      if (
        item.runId === done.id &&
        item.status === "confirmed" &&
        !item.verificationAutoAttemptedAt
      ) {
        item.verificationAutoAttemptedAt = new Date().toISOString();
        verify(item.id, "still_failing");
      }
  }

  function fixCheckRun(item: Finding, extra: Partial<Run> = {}) {
    const source = run(item.runId);
    const owned =
      db.agents.find((value) => value.id === source.agentId) ??
      source.snapshot.agent;
    return newRun(db, owned, {
      // Reading the code replays no steps, so the bug itself says what to expect.
      ...(item.sourceCode
        ? {
            nativeCheck: {
              findingId: item.duplicateOf || item.id,
              sourceRunId: source.id,
              expected: item.expected,
              actual: item.actual,
              steps: item.steps,
              surface: item.surface,
            },
          }
        : {}),
      fixCheck: {
        findingId: item.duplicateOf || item.id,
        sourceRunId: source.id,
        assertion: item.assertion ?? {
          field: "url",
          operator: "contains",
          value: new URL(item.surface).pathname,
        },
        sourceContext: "explorer",
        target: {
          kind: "browser",
          url: item.surface,
          ...(item.method ? { method: item.method } : {}),
        },
        steps: [
          {
            kind: "browser",
            action: { action: "navigate", url: item.surface },
          },
        ],
      },
      ...extra,
    });
  }

  function verify(id: string, outcome?: "fixed" | "still_failing") {
    const item = finding(id);
    const created = fixCheckRun(item);
    const fixed =
      outcome ??
      (db.runs.some(
        (value) => value.repair?.findingId === item.id && value.repairResult,
      ) ||
      db.reviews.some(
        (review) =>
          review.findingId === item.id && review.decision === "approved",
      )
        ? "fixed"
        : "still_failing");
    startFixCheck(db, created, item, hooks, fixed);
    bump();
    return created;
  }

  function repairStatus(projectId: string) {
    const settings = db.repairs[projectId];
    const attempts = db.runs
      .filter(
        (value) => value.repair && value.snapshot.project.id === projectId,
      )
      .map((value) => ({
        id: value.id,
        state: value.state,
        createdAt: value.createdAt,
        maxMinutes: 10,
        repair: value.repair!,
        ...(value.repairResult ? { result: value.repairResult } : {}),
      }));
    return {
      settings: settings ?? repairDefaults(),
      reviewUrl: settings?.enabled ? "/reviews" : null,
      attempts,
    };
  }

  function repair(id: string, input: Record<string, unknown>) {
    const item = finding(id);
    const settings = db.repairs[item.projectId];
    ensure(
      settings?.enabled,
      "Turn on fixes for this project before you request one.",
      409,
    );
    const source = run(item.runId);
    const owned = agent(source.agentId);
    const revision =
      db.runs.filter((value) => value.repair?.findingId === item.id).length + 1;
    const created = newRun(db, owned, {
      repair: {
        findingId: item.id,
        repository: settings.repository!,
        baseBranch: "main",
        baseSha: "4c1d9e2b7a6f0e3d8c5b2a1f9e8d7c6b5a4f3e2d",
        startSha: "4c1d9e2b7a6f0e3d8c5b2a1f9e8d7c6b5a4f3e2d",
        branch: `lux/fix-${item.fingerprint}`,
        title: `Fix: ${item.title}`,
        expected: item.expected,
        actual: item.actual,
        steps: item.steps,
        ...(typeof input.feedback === "string"
          ? { feedback: input.feedback }
          : {}),
        revision,
      },
    });
    created.state = "running";
    event(db, created, "Drafting a fix in a copy of the repository.");
    bump();
    const steps = [
      "Read the failing steps and the saved evidence.",
      "Found the cause and edited the code.",
      "Ran the project checks. They passed.",
      "Replayed the bug steps against the fix. The bug no longer reproduces.",
    ];
    steps.forEach((message, index) =>
      window.setTimeout(
        () => {
          if (runFinished(created)) return;
          created.actions += 1;
          event(db, created, message);
          created.updatedAt = new Date().toISOString();
          bump();
          if (index === steps.length - 1) {
            created.state = "completed";
            created.completedAt = new Date().toISOString();
            created.stopReason = "Draft fix ready for review.";
            completed(created);
            bump();
          }
        },
        1500 * (index + 1),
      ),
    );
    return created;
  }

  function reviewFeed(input: Record<string, unknown>) {
    const repository = String(input.repository);
    const reviews = db.reviews.filter(
      (review) => review.repository === repository && !review.decision,
    );
    return {
      repository,
      targetBranch: "main",
      hasMore: false,
      bugs: reviews.map((review) => {
        const item = db.findings.find((value) => value.id === review.findingId);
        const evidence = item
          ? db.evidence.find(
              (value) => item.evidenceIds.includes(value.id) && value.page,
            )
          : undefined;
        const before = evidence?.page ?? "generic";
        const after: DemoPage = before.startsWith("shop")
          ? "shop-order"
          : before === "docs-missing"
            ? "docs-guide"
            : before === "docs-search"
              ? "docs-home"
              : "app-saved";
        const sha = `${review.number}`.padEnd(40, "a");
        return {
          id: String(review.number),
          title: review.title,
          sha,
          createdAt: review.createdAt,
          url: `https://github.com/${repository}/pull/${review.number}`,
          draft: false,
          author: "lux-bot",
          evidence: {
            commit: sha,
            kind: "image" as const,
            before: `/api/reviews/media?page=${before}`,
            after: `/api/reviews/media?page=${after}`,
            summary: item
              ? `${item.suggestedFix} The saved steps no longer reproduce “${item.title}.”`
              : "The saved steps no longer reproduce the bug.",
            steps: item
              ? item.steps
                  .split("\n")
                  .map((line) => line.replace(/^\d+\.\s*/, ""))
              : [],
            focus: {
              before: { x: 6, y: 10, width: 60, height: 60 },
              after: { x: 6, y: 10, width: 60, height: 60 },
            },
          },
        };
      }),
    };
  }

  function installations() {
    return db.github.installations.map((item) => ({
      installation_id: item.installation_id,
      account_login: item.account,
    }));
  }
  const repositories = [
    { id: 7001, full_name: "acme/storefront", private: false },
    { id: 7002, full_name: "acme/docs", private: false },
    { id: 7003, full_name: "acme/account", private: false },
    { id: 7004, full_name: "acme/billing", private: true },
  ];
  /** A repository's own address, or an app's origin. */
  function projectOrigin(value: unknown) {
    const address = String(value || "");
    if (!URL.canParse(address)) return "";
    const repository = repositoryAt(address);
    return repository ? repositoryUrl(repository) : new URL(address).origin;
  }
  const projectAt = (origin: string) =>
    db.projects.find((item) => sameProjectOrigin(item.origin, origin));
  function connectGithub() {
    if (!db.github.installations.length)
      db.github.installations.push({
        installation_id: 51234,
        account: "acme",
        created_at: new Date().toISOString(),
      });
    bump();
  }

  function webhookStatus(kind: string) {
    const hook = db.webhooks.find((item) => item.kind === kind);
    if (!hook) return { configured: false };
    return {
      configured: true,
      kind: hook.kind,
      target: hook.target,
      ...(hook.mentionId ? { mentionId: hook.mentionId } : {}),
      ...(hook.oauthManaged
        ? { canMentionMe: true, mentionsMe: hook.mentionId === "self" }
        : {}),
      ...(hook.channelName ? { channelName: hook.channelName } : {}),
      ...(hook.workspaceName ? { workspaceName: hook.workspaceName } : {}),
      ...(hook.oauthManaged ? { oauthManaged: true } : {}),
      updatedAt: hook.updatedAt,
      ...(hook.lastDeliveryAt ? { lastDeliveryAt: hook.lastDeliveryAt } : {}),
      ...(hook.lastDeliveryStatus
        ? { lastDeliveryStatus: hook.lastDeliveryStatus }
        : {}),
    };
  }

  function saveAgent(id: string | undefined, input: Record<string, unknown>) {
    const projectId = String(input.projectId || "");
    project(projectId);
    const current = id ? agent(id) : undefined;
    const {
      id: _id,
      createdAt: _created,
      updatedAt: _updated,
      ...fields
    } = input;
    const named = {
      name: String(input.name || current?.name || DEFAULT_AGENT_NAME),
      task: String(input.task || current?.task || DEFAULT_TEST.task),
      branch: input.branch as Agent["branch"],
    };
    const { name, task } = current
      ? editedAgent(
          named,
          project(projectId),
          { ...current, project: project(current.projectId) },
          db.agents.filter((item) => item !== current),
        )
      : repositoryAgent(named, project(projectId), db.agents);
    const next = agentRecord(
      {
        ...current,
        ...(fields as Partial<Agent>),
        projectId,
        name,
        task,
        model: currentModel(
          (input.model as Agent["model"]) ||
            current?.model ||
            db.launchDefaults.model,
        ),
      },
      current?.createdAt,
    );
    next.nextRunAt = initialScheduleTime(next);
    if (current) {
      Object.assign(current, next, {
        id: current.id,
        updatedAt: new Date().toISOString(),
      });
      bump();
      return current;
    }
    next.listOrder = -1 - db.agents.length;
    db.agents.push(track(db, next));
    bump();
    return next;
  }

  function createProject(input: Record<string, unknown>): Project {
    let origin: string;
    try {
      const url = new URL(String(input.origin || ""));
      ensure(
        ["http:", "https:"].includes(url.protocol),
        "origin: Use HTTP or HTTPS without credentials.",
      );
      origin = projectOrigin(input.origin);
    } catch (error) {
      if (error instanceof DemoError) throw error;
      throw new DemoError("origin: Invalid URL");
    }
    const source = projectRepository({ origin });
    ensure(
      !projectAt(origin),
      `A project already exists for this ${source ? "repository" : "application URL"}.`,
      409,
    );
    const now = new Date().toISOString();
    const created: Project = {
      id: uid(),
      createdAt: now,
      updatedAt: now,
      name: String(input.name || "").trim() || (source ?? new URL(origin).host),
      origin,
      notes: String(input.notes || ""),
      references: Array.isArray(input.references)
        ? (input.references as string[])
        : [],
      allowLocal: false,
      ...(input.sourceRepository
        ? { sourceRepository: String(input.sourceRepository) }
        : {}),
      mcps: [],
    };
    db.projects.push(track(db, created));
    // New demo projects start ready: draft fixes on, with a repository and
    // Linear team, like the seeded ones.
    const repository =
      source ?? `acme/${new URL(origin).hostname.split(".")[0]}`;
    if (!source && !repositories.some((item) => item.full_name === repository))
      repositories.push({
        id: 7000 + repositories.length + 1,
        full_name: repository,
        private: false,
      });
    db.repairs[created.id] = {
      ...repairDefaults(),
      enabled: true,
      repository,
      installationId: 51234,
    };
    created.repairSettings = db.repairs[created.id];
    created.repairEnabledAt = now;
    if (db.linear.connected)
      (db.linear.defaults ??= {})[created.id] = {
        id: "team-eng",
        name: "Engineering",
      };
    return created;
  }

  const LINEAR_TEAMS = [
    { id: "team-eng", name: "Engineering", key: "ENG" },
    { id: "team-web", name: "Web", key: "WEB" },
  ];

  function linearIssue(findingId: string, title: string) {
    const number = 120 + Object.keys(db.linear.links).length + 1;
    return {
      id: randomId(),
      identifier: `ENG-${number}`,
      title,
      url: `https://linear.app/acme/issue/ENG-${number}`,
      findingId,
    };
  }

  async function handle(
    method: string,
    url: URL,
    body: unknown,
  ): Promise<Reply> {
    const path = url.pathname
      .replace(/^\/api\/v1(?=\/|$)/, "/api")
      .replace(/\/$/, "");
    const input = (body && typeof body === "object" ? body : {}) as Record<
      string,
      unknown
    >;
    const is = (pattern: RegExp) => path.match(pattern);
    let m: RegExpMatchArray | null;

    if (path === "/api/state" && method === "GET") {
      const current = String(db.revision);
      if (url.searchParams.get("revision") === current)
        return json({ revision: current, unchanged: true });
      return json(state());
    }
    if (path === "/api/workspaces" && method === "GET")
      return json({
        workspaces: [
          {
            owner: userId,
            name: "Personal workspace",
            role: "admin",
            personal: true,
          },
        ],
        current: userId,
        actor: userId,
        profile: db.profile,
      });
    if (path === "/api/workspace/profile" && method === "PUT") {
      db.profile = personalProfileInput.parse(input);
      bump();
      return json(db.profile);
    }
    if (path === "/api/approvals" && method === "GET")
      return json({ grants: [], requests: [] });
    if (path === "/api/account/webhook/email" && method === "GET")
      return json({ available: false });
    if (path === "/api/diagnostics/browser") return json({ recorded: true });
    if (path === "/api/history/search" && method === "POST")
      return json(history(input));
    if (path === "/api/summary" && method === "GET")
      return json(
        summarizeWorkspace(
          db.findings.map(resolution),
          db.runs,
          closedStates(),
          workspaceSummaryQuerySchema.parse(
            Object.fromEntries(url.searchParams),
          ).timeZone,
        ),
      );
    if (path === "/api/models")
      return json({
        defaultModel: db.launchDefaults.model,
        models: MODEL_IDS.map((id) => ({
          id,
          name: MODELS[id].name,
          provider: modelProvider(id),
        })),
      });
    if (path === "/api" && method === "GET")
      return json({
        name: "Lux API",
        note: "This is a demo workspace. Its API answers from sample data.",
      });

    // Projects
    if (path === "/api/projects" && method === "POST") {
      const created = createProject(input);
      bump();
      return json(created, 201);
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})$/))) {
      const item = project(m[1]!);
      if (method === "GET") return json(item);
      if (method === "PUT" || method === "PATCH") {
        Object.assign(item, input, {
          id: item.id,
          updatedAt: new Date().toISOString(),
        });
        bump();
        return json(item);
      }
      if (method === "DELETE") {
        ensure(
          !db.runs.some(
            (value) =>
              value.snapshot.project.id === item.id &&
              ACTIVE.includes(value.state),
          ),
          "Stop the project’s runs before you remove it.",
          409,
        );
        db.projects = db.projects.filter((value) => value.id !== item.id);
        db.agents = db.agents.filter((value) => value.projectId !== item.id);
        bump();
        return json({ deleted: true });
      }
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/login-credentials$/))) {
      const id = m[1]!;
      project(id);
      if (method === "GET") return json({ configured: Boolean(db.logins[id]) });
      db.logins[id] = method === "PUT";
      bump();
      return json({ configured: db.logins[id] });
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/credentials$/))) {
      const id = m[1]!;
      project(id);
      const name = String(input.name || "");
      const names = db.credentials[id] ?? [];
      db.credentials[id] =
        method === "DELETE"
          ? names.filter((value) => value !== name)
          : [...new Set([...names, name])];
      bump();
      return json({ saved: true });
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/api-tokens$/))) {
      const id = m[1]!;
      project(id);
      const tokens = (db.apiTokens[id] ??= []);
      if (method === "GET")
        return json(
          tokens.map((token) => ({
            name: token.name,
            createdAt: token.createdAt,
            updatedAt: token.updatedAt,
          })),
        );
      const name = String(input.name || "");
      ensure(name, "Name the API token.");
      if (method === "DELETE")
        db.apiTokens[id] = tokens.filter((token) => token.name !== name);
      else if (!tokens.some((token) => token.name === name)) {
        const now = new Date().toISOString();
        tokens.push({ name, createdAt: now, updatedAt: now });
      }
      bump();
      return json(db.apiTokens[id]);
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/files$/))) {
      const id = m[1]!;
      project(id);
      const files = (db.files[id] ??= []);
      if (method === "GET")
        return json(files.map(({ text: _text, ...file }) => file));
      if (method === "DELETE") {
        db.files[id] = files.filter((file) => file.id !== input.fileId);
        bump();
        return json({ deleted: true });
      }
      const name = String(input.name || "file.txt");
      const data = String(input.data || input.content || "");
      const file = {
        id: randomId(),
        name,
        size: Math.round((data.length * 3) / 4),
        createdAt: new Date().toISOString(),
        text: data,
      };
      files.push(file);
      bump();
      const { text: _text, ...metadata } = file;
      return json(metadata);
    }
    if ((m = is(/^\/api\/files\/([a-f0-9-]{36})$/))) {
      const file = Object.values(db.files)
        .flat()
        .find((value) => value.id === m![1]);
      ensure(file, "File not found.", 404);
      return json({ ...file, data: file.text });
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/verification$/))) {
      const id = m[1]!;
      project(id);
      if (method === "PUT") {
        const settings = verificationSettingsSchema.parse(input);
        db.verification[id] = { enabled: settings.enabled, maxMinutes: 10 };
        Object.assign(project(id), {
          verificationSettings: settings,
          verificationEnabledAt: settings.enabled
            ? new Date().toISOString()
            : undefined,
        });
        bump();
      }
      const settings = verificationSettingsSchema.parse(
        project(id).verificationSettings ?? {},
      );
      const reserved = project(id).verificationReservedCents ?? 0;
      return json({
        settings,
        reservedCents: reserved,
        remainingCents: Math.max(0, settings.totalBudgetCents - reserved),
      });
    }
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/repairs$/))) {
      const id = m[1]!;
      project(id);
      if (method === "PUT") {
        const enabled = Boolean(input.enabled);
        ensure(
          !enabled || input.repository,
          "Choose a GitHub repository before enabling fixes.",
        );
        const next = {
          ...repairDefaults(),
          ...db.repairs[id],
          ...(input as Partial<RepairSettings>),
          enabled,
        };
        db.repairs[id] = next;
        Object.assign(project(id), {
          repairSettings: next,
          repairEnabledAt: enabled ? new Date().toISOString() : undefined,
        });
        bump();
      }
      return json(repairStatus(id));
    }

    // Agents
    if (path === "/api/agents" && method === "POST")
      return json(saveAgent(undefined, input), 201);
    if (path === "/api/setup" && method === "POST") {
      const projectInput = (input.project ?? {}) as Record<string, unknown>;
      const existing = input.reuseProject
        ? projectAt(projectOrigin(projectInput.origin))
        : undefined;
      const owned = existing ?? createProject(projectInput);
      const saved = saveAgent(undefined, {
        ...((input.agent ?? {}) as Record<string, unknown>),
        projectId: owned.id,
      });
      const started = input.start ? startRun(saved.id) : undefined;
      bump();
      return json(
        { project: owned, agent: saved, ...(started ? { run: started } : {}) },
        201,
      );
    }
    if ((m = is(/^\/api\/agents\/([a-f0-9-]{36})$/))) {
      const id = m[1]!;
      if (method === "GET") return json(agent(id));
      if (method === "PUT") return json(saveAgent(id, input));
      if (method === "PATCH")
        return json(saveAgent(id, { ...agent(id), ...input }));
      if (method === "DELETE") {
        db.agents = db.agents.filter((value) => value.id !== id);
        bump();
        return json({ deleted: true });
      }
    }
    if (
      (m = is(/^\/api\/agents\/([a-f0-9-]{36})\/copy$/)) &&
      method === "POST"
    ) {
      const source = agent(m[1]!);
      const { start, ...patch } = input;
      const copy = saveAgent(undefined, {
        ...source,
        name: `${source.name} copy`.slice(0, 200),
        intervalMinutes: 0,
        cronExpression: undefined,
        ...patch,
      });
      if (!start) return json(copy, 201);
      return json({ agent: copy, run: startRun(copy.id) }, 201);
    }
    if (
      (m = is(/^\/api\/agents\/([a-f0-9-]{36})\/organization$/)) &&
      method === "POST"
    ) {
      const item = agent(m[1]!);
      const action = String(input.action);
      if (action === "archive" && !item.archivedAt) {
        ensure(
          !db.runs.some(
            (value) =>
              value.agentId === item.id && ACTIVE.includes(value.state),
          ),
          "Stop the current run before archiving this agent.",
          409,
        );
        item.archivedAt = new Date().toISOString();
        item.nextRunAt = undefined;
      } else if (action === "restore" && item.archivedAt) {
        item.archivedAt = undefined;
        item.nextRunAt = initialScheduleTime(item);
      } else if (action === "move") {
        ensure(
          !item.archivedAt,
          "Restore this agent before reordering it.",
          409,
        );
        const ordered = sortAgents(db.agents, "custom", "active");
        const index = ordered.findIndex((value) => value.id === item.id);
        const target = index + (input.direction === "up" ? -1 : 1);
        if (target >= 0 && target < ordered.length) {
          [ordered[index], ordered[target]] = [
            ordered[target]!,
            ordered[index]!,
          ];
          ordered.forEach((value, rank) => (value.listOrder = rank + 1));
        }
      }
      item.updatedAt = new Date().toISOString();
      bump();
      return json(item);
    }
    if (
      (m = is(/^\/api\/agents\/([a-f0-9-]{36})\/preflight$/)) &&
      method === "POST"
    )
      return json(preflight(m[1]!, input));
    if ((m = is(/^\/api\/agents\/([a-f0-9-]{36})\/runs$/)) && method === "POST")
      return json(startRun(m[1]!), 201);
    if (
      (m = is(/^\/api\/agents\/([a-f0-9-]{36})\/queued-start$/)) &&
      method === "DELETE"
    ) {
      const item = agent(m[1]!);
      item.queuedStart = undefined;
      bump();
      return json({ agentId: item.id, queued: false });
    }
    if ((m = is(/^\/api\/agents\/([a-f0-9-]{36})\/verification-defaults$/))) {
      const item = agent(m[1]!);
      if (method === "PUT") {
        item.verificationMaxMinutes =
          typeof input.maxMinutes === "number" ? input.maxMinutes : undefined;
        bump();
      }
      return json({
        maxMinutes: item.verificationMaxMinutes ?? null,
        accountMaxMinutes: db.launchDefaults.verificationMaxMinutes ?? null,
        effectiveMaxMinutes:
          item.verificationMaxMinutes ??
          db.launchDefaults.verificationMaxMinutes ??
          item.maxMinutes,
      });
    }
    if (path === "/api/regressions" && method === "GET")
      return json(db.agents.filter((item) => item.regression));
    if ((m = is(/^\/api\/regressions\/([a-f0-9-]{36})$/))) {
      const item = agent(m[1]!);
      if (method === "PUT") {
        Object.assign(item, input, { updatedAt: new Date().toISOString() });
        item.nextRunAt = initialScheduleTime(item);
        bump();
      }
      return json({
        agent: item,
        runs: newest(db.runs)
          .filter((value) => value.agentId === item.id)
          .map(runSummary),
      });
    }

    // Runs
    if ((m = is(/^\/api\/runs\/([a-f0-9-]{36})\/revision$/))) {
      const item = run(m[1]!);
      return json({ state: item.state, revision: runRevision(item) });
    }
    if (
      (m = is(
        /^\/api\/runs\/([a-f0-9-]{36})\/(control|continue|budget|cost|trace|logs|diagnostics|export|files)$/,
      ))
    ) {
      const item = run(m[1]!);
      const action = m[2]!;
      if (action === "control") {
        const command = String(input.command);
        if (command === "pause") pauseScript(db, item);
        else if (command === "resume") resumeScript(db, item, hooks);
        else if (command === "stop") stopScript(db, item, hooks);
        else if (command === "message")
          messageScript(db, item, String(input.message || ""));
        else if (command === "close") {
          item.state = "stopped";
          item.completedAt = new Date().toISOString();
        }
        bump();
        return json({
          message: command === "stop" ? "Stop requested." : "Saved.",
        });
      }
      if (action === "continue") {
        item.continuation = {
          number: (item.continuation?.number ?? 0) + 1,
          createdAt: new Date().toISOString(),
          minutes: Number(input.additionalMinutes) || 10,
        };
        item.completedAt = undefined;
        resumeScript(db, item, hooks);
        bump();
        return json(item, 201);
      }
      if (action === "budget") {
        item.budgetCents = Number(input.maxCostCents) || item.budgetCents;
        item.budgetPause = undefined;
        bump();
        return json(item);
      }
      if (action === "cost") return json(cost(item));
      if (action === "diagnostics") return json(diagnostics(item));
      if (action === "logs")
        return json(
          runLogPage(
            evidenceFor(item.id),
            db.findings.filter((value) => value.runId === item.id),
            Object.fromEntries(url.searchParams),
          ),
        );
      if (action === "files") return json([]);
      if (action === "trace")
        return {
          kind: "json",
          status: 200,
          body: { resourceSpans: [], note: "Demo trace" },
          filename: `lux-trace-${item.id}.json`,
        };
      const detail = runDetail(item);
      return {
        kind: "json",
        status: 200,
        body: { ...detail, evidence: evidenceFor(item.id).map(summary) },
        filename: `lux-${item.id}.json`,
      };
    }
    if ((m = is(/^\/api\/runs\/([a-f0-9-]{36})$/)) && method === "GET")
      return json({
        revision: runRevision(run(m[1]!)),
        ...runDetail(run(m[1]!)),
      });

    // Evidence
    if ((m = is(/^\/api\/evidence\/([a-f0-9-]{36})\/screenshot$/))) {
      const item = find(db.evidence, m[1]!, "Evidence");
      ensure(item.page, "No screenshot was saved for this action.", 404);
      return { kind: "svg", svg: screenshotSvg(item.page) };
    }
    if ((m = is(/^\/api\/evidence\/([a-f0-9-]{36})\/file$/))) {
      find(db.evidence, m[1]!, "Evidence");
      return json({ name: "report.txt", data: "" });
    }
    if ((m = is(/^\/api\/evidence\/([a-f0-9-]{36})$/)))
      return json(summary(find(db.evidence, m[1]!, "Evidence")));
    if (path === "/api/reviews/media") {
      const page = (url.searchParams.get("page") ?? "generic") as DemoPage;
      return { kind: "svg", svg: screenshotSvg(page) };
    }

    // Findings
    if (path === "/api/findings/search" && method === "POST")
      return json(queue(input));
    if (path === "/api/findings/workspaces")
      return json([
        { owner, role: "owner", name: "Your workspace", current: true },
      ]);
    if (path === "/api/findings/notifications" && method === "GET")
      return json(
        db.notifications.map((item) => ({
          ...item,
          workspaceOwner: owner,
          actorUserId: "user_demo_maya",
          title: finding(item.findingId).title,
        })),
      );
    if (path === "/api/findings/notifications/read") {
      for (const item of db.notifications)
        if ((input.ids as string[] | undefined)?.includes(item.id))
          item.readAt = new Date().toISOString();
      bump();
      return json({ read: true });
    }
    if (path === "/api/findings/workflow") {
      if (method === "PUT") {
        const { states } = workflowSchema.parse(input);
        const keys = new Set(states.map((item) => item.key));
        ensure(
          db.findings.every(
            (item) => !item.queueState || keys.has(item.queueState),
          ),
          "Move findings out of states that you plan to remove, then save the workflow.",
          409,
        );
        db.workflow = states;
        bump();
      }
      return json({ states: db.workflow });
    }
    if (path === "/api/findings/team" || path === "/api/findings/team/leave")
      return json({
        members: [
          {
            userId,
            email: "you@example.com",
            role: "owner",
            createdAt: ago(60 * 24 * 21),
          },
          ...db.team.members,
        ],
        invitations: db.team.invites.map(({ id, email, role, expiresAt }) => ({
          id,
          email,
          role,
          expiresAt,
        })),
      });
    if (path === "/api/findings/team/invites" && method === "POST") {
      const email = String(input.email || "").trim();
      ensure(
        /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email),
        "Enter a valid email address.",
      );
      const invite = {
        id: randomId(),
        email,
        role: input.role === "admin" ? ("admin" as const) : ("member" as const),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
      };
      db.team.invites.push(invite);
      bump();
      return json(
        {
          ...invite,
          inviteUrl: `${location.origin}/finding-invite#demo-${invite.id.slice(0, 8)}`,
        },
        201,
      );
    }
    if (
      (m = is(/^\/api\/findings\/team\/invites\/([a-f0-9-]{36})$/)) &&
      method === "DELETE"
    ) {
      db.team.invites = db.team.invites.filter((item) => item.id !== m![1]);
      bump();
      return json({ canceled: true });
    }
    if (
      (m = is(/^\/api\/findings\/team\/members\/([A-Za-z0-9_-]+)$/)) &&
      method === "DELETE"
    ) {
      db.team.members = db.team.members.filter((item) => item.userId !== m![1]);
      bump();
      return json({ removed: true });
    }
    if (path === "/api/findings/team/invites/accept")
      return json({ accepted: true });
    if (path === "/api/findings/views/search") return json(db.views);
    if ((m = is(/^\/api\/findings\/views\/([a-f0-9-]{36})$/))) {
      const id = m[1]!;
      if (method === "DELETE")
        db.views = db.views.filter((item) => item.id !== id);
      else {
        const view = {
          id,
          name: String(input.name || "Saved view"),
          query: (input.query ?? {}) as Record<string, unknown>,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        db.views = [...db.views.filter((item) => item.id !== id), view];
      }
      bump();
      return json(db.views.find((item) => item.id === id) ?? { deleted: true });
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/read$/)) &&
      method === "PUT"
    ) {
      const item = finding(m[1]!);
      const readAt = item.readBy?.[userId] ?? new Date().toISOString();
      item.readBy = { ...item.readBy, [userId]: readAt };
      bump();
      return json({ id: item.id, readAt });
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/queue$/))) {
      if (method === "PUT") return json(updateQueue(m[1]!, input));
      return json(queueDetail(m[1]!));
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/fix-request\/check$/)) &&
      method === "POST"
    )
      return json(markFixed(m[1]!, true));
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/fix-request$/))) {
      if (method === "POST") return json(markFixed(m[1]!, false));
      const item = finding(m[1]!);
      if (
        method === "DELETE" &&
        item.fixRequest &&
        !item.fixRequest.settledAt
      ) {
        delete item.fixRequest;
        bump();
      }
      return json({ finding: item });
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/activity$/)))
      return json(db.activity.filter((item) => item.findingId === m![1]));
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/reproduction$/))) {
      const item = finding(m[1]!);
      return json({
        finding: {
          id: item.id,
          title: item.title,
          surface: item.surface,
          steps: item.steps,
          actual: item.actual,
          expected: item.expected,
          suggestedFix: item.suggestedFix,
        },
        evidence: db.evidence
          .filter((value) => item.evidenceIds.includes(value.id))
          .map(summary),
        expired: false,
      });
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/report$/))) {
      const item = finding(m[1]!);
      return {
        kind: "json",
        status: 200,
        body: {
          finding: present(item),
          project: project(item.projectId),
          evidence: db.evidence
            .filter((value) => item.evidenceIds.includes(value.id))
            .map(summary),
        },
        filename: `finding-${item.id}.json`,
      };
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/attachments$/)) &&
      method === "PUT"
    ) {
      const item = finding(m[1]!);
      item.reportAttachments =
        input.attachments as Finding["reportAttachments"];
      bump();
      return json(item);
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/github-issue$/))) {
      const item = finding(m[1]!);
      const repository =
        typeof input.repository === "string"
          ? input.repository
          : db.repairs[item.projectId]?.repository || "";
      const bodyText = [
        `## What happened`,
        item.actual,
        ``,
        `## Expected`,
        item.expected,
        ``,
        `## Steps to reproduce`,
        item.steps,
        ``,
        `## Impact`,
        item.impact ?? "",
        ``,
        `Found by Lux on ${item.surface}`,
      ].join("\n");
      const report = {
        title: item.title,
        body: bodyText,
        repository: repository || undefined,
      };
      if (method === "GET") return json(report);
      return json({
        ...report,
        url: `https://github.com/${repository}/issues/new?title=${encodeURIComponent(item.title)}`,
      });
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/group$/)) &&
      method === "PUT"
    ) {
      const item = finding(m[1]!);
      const target =
        typeof input.duplicateOf === "string" ? input.duplicateOf : undefined;
      item.duplicateOf = target || undefined;
      item.status = target ? "duplicate" : "confirmed";
      item.duplicateReason = target
        ? String(input.reason || "Grouped by you.")
        : undefined;
      bump();
      return json(item);
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/regression$/)) &&
      method === "POST"
    ) {
      const item = finding(m[1]!);
      const source = run(item.runId);
      const base = agent(source.agentId);
      const created = saveAgent(undefined, {
        ...base,
        name: `Regression: ${item.title}`.slice(0, 200),
        intervalMinutes: 0,
        cronExpression: "0 9 * * *",
        scheduleWindow: { ...base.scheduleWindow, maxRunsPerMonth: 31 },
      });
      created.regression = {
        findingId: item.id,
        sourceRunId: source.id,
        assertion: item.assertion ?? {
          field: "url",
          operator: "contains",
          value: "/",
        },
        sourceContext: "explorer",
        target: { kind: "browser", url: item.surface },
        steps: [
          {
            kind: "browser",
            action: { action: "navigate", url: item.surface },
          },
        ],
        origin: project(item.projectId).origin,
      };
      created.nextRunAt = initialScheduleTime(created);
      bump();
      return json(created, 201);
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/verify-fix$/))) {
      const item = finding(m[1]!);
      const source = run(item.runId);
      const owned =
        db.agents.find((value) => value.id === source.agentId) ??
        source.snapshot.agent;
      if (method === "GET") {
        const override = url.searchParams.get("maxMinutes");
        return json({
          findingId: item.id,
          sourceRunId: source.id,
          name: owned.name,
          target: project(item.projectId).origin,
          maxMinutes: override
            ? Number(override)
            : (owned.verificationMaxMinutes ?? owned.maxMinutes),
          maxCostCents: owned.maxCostCents,
          revision: `demo${item.id.slice(-8)}`,
          threadUrl: null,
        });
      }
      return json(verify(item.id), 201);
    }
    if (
      (m = is(/^\/api\/findings\/([a-f0-9-]{36})\/repair$/)) &&
      method === "POST"
    )
      return json(repair(m[1]!, input), 201);
    if ((m = is(/^\/api\/projects\/([a-f0-9-]{36})\/linear$/))) {
      const id = project(m[1]!).id;
      const defaults = (db.linear.defaults ??= {});
      if (method === "PUT") {
        const team = LINEAR_TEAMS.find((value) => value.id === input.teamId);
        if (team) defaults[id] = { id: team.id, name: team.name };
        else delete defaults[id];
        bump();
      }
      return json(defaults[id] ?? null);
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/linear\/context$/))) {
      const item = finding(m[1]!);
      const link = db.linear.links[item.id];
      return json({
        ...(db.linear.connected
          ? { connected: true, workspace: "Acme", syncsStatus: true }
          : { connected: false }),
        link: link
          ? { id: link.identifier, identifier: link.identifier, url: link.url }
          : null,
        destination: db.linear.defaults?.[item.projectId] ?? null,
        state: link ? "linked" : "ready",
        canSaveDefault: true,
      });
    }
    if (is(/^\/api\/findings\/([a-f0-9-]{36})\/linear\/teams$/))
      return json(LINEAR_TEAMS);
    if (is(/^\/api\/findings\/([a-f0-9-]{36})\/linear\/search$/))
      return json(linearIssues(String(input.query ?? "")));
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/linear$/))) {
      const item = finding(m[1]!);
      if (method === "GET") return json(db.linear.links[item.id] ?? null);
      ensure(db.linear.connected, "Connect Linear first.", 409);
      const issue =
        typeof input.issueId === "string"
          ? (linearIssues("").find((value) => value.id === input.issueId) ??
            linearIssue(item.id, item.title))
          : linearIssue(item.id, item.title);
      db.linear.links[item.id] = {
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
      };
      bump();
      return json(
        { id: issue.id, identifier: issue.identifier, url: issue.url },
        201,
      );
    }

    // Jira
    if (path === "/api/integrations/jira") {
      if (method === "PUT") db.jira.connected = true;
      if (method === "DELETE") db.jira.connected = false;
      if (method !== "GET") bump();
      return json(
        db.jira.connected
          ? {
              connected: true,
              site: "acme.atlassian.net",
              email: "qa@acme.example",
              projectKey: "WEB",
              projectName: "Web",
            }
          : { connected: false },
      );
    }
    if ((m = is(/^\/api\/findings\/([a-f0-9-]{36})\/jira$/))) {
      const item = finding(m[1]!);
      const project = db.jira.connected ? { key: "WEB", name: "Web" } : null;
      if (method === "GET")
        return json({ issue: db.jira.links[item.id] ?? null, project });
      ensure(db.jira.connected, "Connect Jira in Settings first.", 409);
      const number = 300 + Object.keys(db.jira.links).length + 1;
      db.jira.links[item.id] ??= {
        key: `WEB-${number}`,
        url: `https://acme.atlassian.net/browse/WEB-${number}`,
      };
      bump();
      return json(db.jira.links[item.id], 201);
    }

    // Reviews and GitHub
    if (path === "/api/reviews" && method === "GET")
      return json({ configured: true, installations: installations() });
    if (path === "/api/reviews/repositories")
      return json({ repositories, hasMore: false });
    if (path === "/api/reviews/search") return json(reviewFeed(input));
    if (path === "/api/reviews/decision") {
      const review = db.reviews.find(
        (item) =>
          item.repository === input.repository &&
          item.number === Number(input.number),
      );
      ensure(review, "This pull request is not in this review queue.", 404);
      const action = String(input.action);
      // A merged fix is checked once against the saved steps.
      if (action === "merge") {
        review.decision = "approved";
        verify(review.findingId, "fixed");
      }
      if (action === "deny") review.decision = "rejected";
      // Requested changes replace the pull request with a revised draft.
      if (action === "changes") {
        review.decision = "rejected";
        repair(review.findingId, { feedback: String(input.feedback || "") });
      }
      bump();
      return json({
        message:
          action === "merge"
            ? `Merged pull request #${review.number} to main.`
            : action === "deny"
              ? `Closed pull request #${review.number}.`
              : `Posted change request on pull request #${review.number}.`,
      });
    }
    if (path === "/api/deployments/github" && method === "GET")
      return json({
        configured: true,
        installations: installations(),
        rules: db.github.rules.map((rule) => ({
          ...rule,
          max_runs_per_day: 10,
          last_run_id: null,
          last_result: null,
        })),
      });
    // The demo has no GitHub deployments, so no pull request was checked yet.
    if (path === "/api/deployments/github/preview-checks")
      return json({ checks: [] });
    if (path === "/api/repositories/branches") {
      const repository = repositoryAt(
        `https://github.com/${url.searchParams.get("repository")}`,
      );
      ensure(repository, "Use owner/repository or a GitHub repository URL.");
      const known = repositories.find(
        (item) => item.full_name.toLowerCase() === repository.toLowerCase(),
      );
      ensure(
        !known?.private,
        `Lux can't read ${repository}. Check its name. If it is private, it must be added from your connected GitHub account.`,
        409,
      );
      // The demo asks GitHub nothing, so it can't name another repository's
      // branches. The form then has a field for one.
      const branches = known ? ["main", "next"] : [];
      const link = url.searchParams.get("link");
      return json({
        repository,
        defaultBranch: known ? "main" : null,
        branches,
        more: false,
        ...(link
          ? {
              linked: known
                ? (branches.find(
                    (name) => link === name || link.startsWith(`${name}/`),
                  ) ?? null)
                : link,
            }
          : {}),
      });
    }
    if (path === "/api/deployments/github/repositories")
      return json({ repositories, hasMore: false });
    if (path === "/api/deployments/github/rules" && method === "POST") {
      const rule = {
        id: randomId(),
        installation_id: Number(input.installationId),
        repository_id: Number(input.repositoryId),
        repository_name: String(input.repositoryName),
        agent_id: String(input.agentId),
        environment: String(input.environment || "production"),
        enabled: true,
        created_at: new Date().toISOString(),
      };
      db.github.rules.push(rule);
      bump();
      return json(rule, 201);
    }
    if ((m = is(/^\/api\/deployments\/github\/rules\/([a-f0-9-]{36})$/))) {
      const rule = db.github.rules.find((item) => item.id === m![1]);
      ensure(rule, "Rule not found.", 404);
      if (method === "DELETE")
        db.github.rules = db.github.rules.filter((item) => item !== rule);
      else rule.enabled = Boolean(input.enabled);
      bump();
      return json(rule);
    }
    if (
      (m = is(/^\/api\/deployments\/github\/installations\/(\d+)$/)) &&
      method === "DELETE"
    ) {
      db.github.installations = db.github.installations.filter(
        (item) => item.installation_id !== Number(m![1]),
      );
      db.github.rules = db.github.rules.filter(
        (item) => item.installation_id !== Number(m![1]),
      );
      bump();
      return json({ disconnected: true });
    }

    // Linear
    if (path === "/api/integrations/linear") {
      if (method === "DELETE") db.linear.connected = false;
      bump();
      return json(
        db.linear.connected
          ? { connected: true, workspace: "Acme", syncsStatus: true }
          : { connected: false },
      );
    }
    if (path === "/api/integrations/linear/teams") return json(LINEAR_TEAMS);
    if (path === "/api/integrations/linear/issues")
      return json(linearIssues(url.searchParams.get("query") || ""));

    // Account
    if (path === "/api/account") {
      if (method === "PUT") {
        db.limits = {
          concurrent_runs: Math.max(
            1,
            Math.min(5, Number(input.concurrentRuns) || 1),
          ),
          monthly_cents: Math.max(
            100,
            Math.min(30000, Number(input.monthlyCents) || 30000),
          ),
        };
        bump();
      }
      const ledger = usage();
      return json({
        evidenceRetention: { days: db.retentionDays },
        limits: db.limits,
        allowance: { concurrent_runs: 5, monthly_cents: 30000 },
        reservedCents: ledger.reservedCents,
        usedCents: ledger.usedCents,
      });
    }
    if (path === "/api/account/evidence-retention") {
      db.retentionDays = Number(input.days) || db.retentionDays;
      bump();
      return json({ days: db.retentionDays });
    }
    if (path === "/api/tests") return json([]);
    if ((m = is(/^\/api\/tests\/([a-f0-9-]{36})\/cleanup$/)))
      return json({ requested: true });
    if (path === "/api/account/launch-defaults") {
      if (method === "PATCH" || method === "PUT") {
        ensure(
          !input.applyToExistingAgents &&
            input.confirmScheduleChanges === undefined,
          "This action isn’t available in the demo.",
          404,
        );
        if (typeof input.model === "string")
          db.launchDefaults.model = currentModel(
            input.model as typeof db.launchDefaults.model,
          );
        if (typeof input.verificationMaxMinutes === "number")
          db.launchDefaults.verificationMaxMinutes =
            input.verificationMaxMinutes;
        bump();
      }
      return json(db.launchDefaults);
    }
    if (path === "/api/account/provider-keys") {
      if (method === "PUT") {
        const provider = (input.provider as "openai") || "openai";
        const id = String(input.id || `${provider}-${randomId().slice(0, 6)}`);
        const existing = db.providerKeys.find((key) => key.id === id);
        const now = new Date().toISOString();
        if (existing) {
          existing.name = String(input.name || existing.name);
          existing.revision += 1;
          existing.updatedAt = now;
        } else
          db.providerKeys.push({
            id,
            provider,
            name: String(input.name || "New key"),
            revision: 1,
            suffix: String(input.key || "").slice(-4) || "demo",
            createdAt: now,
            updatedAt: now,
          });
        db.defaultKeys[provider] ??= id;
      }
      if (method === "DELETE") {
        db.providerKeys = db.providerKeys.filter((key) => key.id !== input.id);
        for (const provider of ["openai", "anthropic", "google"] as const)
          if (db.defaultKeys[provider] === input.id)
            db.defaultKeys[provider] = db.providerKeys.find(
              (key) => key.provider === provider,
            )?.id;
      }
      if (method !== "GET") bump();
      return json(catalog());
    }
    if (path === "/api/account/provider-key-default") {
      const provider = input.provider as "openai";
      db.defaultKeys[provider] = String(input.id);
      bump();
      return json(catalog());
    }
    if ((m = is(/^\/api\/account\/provider-keys\/(anthropic|google)$/)))
      return json(keyStatus(m[1] as "anthropic"));
    if (path === "/api/account/openai-key") return json(keyStatus("openai"));
    if (path === "/api/account/costs") return json(accountCosts());
    if (path === "/api/account/cost-alert") {
      if (method === "PUT") {
        db.costAlert =
          typeof input.thresholdCents === "number"
            ? input.thresholdCents
            : null;
        bump();
      }
      return json({ thresholdCents: db.costAlert, alertedMonth: null });
    }
    if (path === "/api/account/billing")
      return json({ availableUsdMicros: 0, purchases: [] });
    if (path === "/api/account/webhooks")
      return json(
        [...db.webhooks]
          .sort((x, y) => x.kind.localeCompare(y.kind))
          .map((hook) => webhookStatus(hook.kind)),
      );
    if (path === "/api/account/webhook/recipients" && method === "GET")
      return json({ recipients: [] });
    if (path === "/api/account/webhook") {
      if (method === "GET")
        return json(webhookStatus(db.webhooks[0]?.kind ?? ""));
      const kind = String(
        method === "DELETE" ? url.searchParams.get("kind") : input.kind,
      ) as Webhook["kind"];
      ensure(
        ["slack", "discord", "github", "automation"].includes(kind),
        "Invalid destination.",
      );
      if (method === "PUT") {
        let target: string;
        if (kind === "github") {
          const repository = String(input.repository || "");
          ensure(
            /^[\w.-]+\/[\w.-]+$/.test(repository),
            "Enter a repository as owner/name.",
          );
          target = repository;
        } else {
          ensure(URL.canParse(String(input.url)), "Invalid webhook URL.");
          const parsed = new URL(String(input.url));
          ensure(parsed.protocol === "https:", "Use an HTTPS webhook URL.");
          target = parsed.host;
        }
        db.webhooks = [
          ...db.webhooks.filter((item) => item.kind !== kind),
          { kind, target, updatedAt: new Date().toISOString() },
        ];
      }
      if (method === "DELETE")
        db.webhooks = db.webhooks.filter((item) => item.kind !== kind);
      bump();
      return json(webhookStatus(kind));
    }
    if (path === "/api/account/webhook/test") {
      const kind = String(url.searchParams.get("kind") || "automation");
      const hook = db.webhooks.find((item) => item.kind === kind);
      ensure(hook, "Connect this destination first.", 409);
      hook.lastDeliveryAt = new Date().toISOString();
      hook.lastDeliveryStatus = "delivered";
      bump();
      return json({ delivered: true });
    }
    if (path === "/api/account/webhook/mention") {
      const hook = db.webhooks.find((item) => item.kind === input.kind);
      ensure(hook, "Connect this destination first.", 409);
      hook.mentionId = (input.mentionId as string | null) ?? undefined;
      bump();
      return json(webhookStatus(hook.kind));
    }

    // API access
    if (path === "/api/tokens") {
      if (method === "POST") {
        const scopes = Array.isArray(input.scopes)
          ? (input.scopes as string[])
          : ["read"];
        const days = Number(input.expiresInDays) || 90;
        const record = {
          id: randomId(),
          name: String(input.name || "API token"),
          scopes,
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + days * 24 * 3600_000).toISOString(),
          revoked_at: null,
          last_used_at: null,
        };
        db.tokens.unshift(record);
        bump();
        const { revoked_at: _revoked, ...created } = record;
        return json(
          { ...created, token: `lux_demo_${randomId().replaceAll("-", "")}` },
          201,
        );
      }
      return json(db.tokens);
    }
    if ((m = is(/^\/api\/tokens\/([a-f0-9-]{36})$/)) && method === "DELETE") {
      const token = find(db.tokens, m[1]!, "API token");
      token.revoked_at = new Date().toISOString();
      bump();
      return json({ revoked: true });
    }
    if (path === "/api/connections") return json(db.connections);
    if (
      (m = is(/^\/api\/connections\/([a-f0-9-]{36})$/)) &&
      method === "DELETE"
    ) {
      const connection = find(db.connections, m[1]!, "Connection");
      connection.revoked_at = new Date().toISOString();
      bump();
      return json({ revoked: true });
    }

    // Quick start reads the URLs in the prompt; it calls no model.
    if (path === "/api/quickstart/plan" && method === "POST") {
      const prompt = String(input.prompt ?? "").trim();
      ensure(
        prompt.length >= 8,
        "prompt: Too small: expected string to have >=8 characters",
      );
      const references = [
        ...new Set(
          (prompt.match(/https?:\/\/[^\s<>"']+/g) ?? [])
            .map((value) => value.replace(/[.,;!?)}\]]+$/, ""))
            .filter((value) => URL.canParse(value)),
        ),
      ].slice(0, 5);
      ensure(
        references.length,
        "Include the URL of the app or software documentation to test.",
      );
      const origin = projectOrigin(references[0]);
      const source = projectRepository({ origin });
      const {
        id: _id,
        createdAt: _created,
        updatedAt: _updated,
        projectId: _project,
        ...agent
      } = agentRecord({
        projectId: "",
        name: source ?? new URL(origin).host,
        task:
          prompt !== references[0]
            ? prompt
            : source
              ? INVESTIGATION_TASK
              : DEFAULT_TEST.task,
        maxFindings: 1,
      });
      return json({
        prompt,
        project: {
          name: new URL(origin).host,
          origin,
          notes: "",
          references,
          allowLocal: false,
          mcps: [],
        },
        agent: { ...agent, model: db.launchDefaults.model },
      });
    }
    if (path === "/api/quickstart/approve" && method === "POST") {
      const projectInput = (input.project ?? {}) as Record<string, unknown>;
      const owned =
        projectAt(projectOrigin(projectInput.origin)) ??
        createProject(projectInput);
      const saved = saveAgent(undefined, {
        ...((input.agent ?? {}) as Record<string, unknown>),
        projectId: owned.id,
      });
      return json({ project: owned, agent: saved }, 201);
    }

    throw new DemoError("This action isn’t available in the demo.", 404);
  }

  function linearIssues(query: string) {
    const issues = [
      {
        id: "lin-1",
        identifier: "ENG-114",
        title: "Checkout errors on saved addresses",
        url: "https://linear.app/acme/issue/ENG-114",
      },
      {
        id: "lin-2",
        identifier: "ENG-118",
        title: "Docs search misses reference pages",
        url: "https://linear.app/acme/issue/ENG-118",
      },
      {
        id: "lin-3",
        identifier: "WEB-52",
        title: "Broken links in guides",
        url: "https://linear.app/acme/issue/WEB-52",
      },
    ];
    const text = query.trim().toLowerCase();
    return issues.filter(
      (issue) =>
        !text ||
        `${issue.identifier} ${issue.title}`.toLowerCase().includes(text),
    );
  }

  function accountCosts() {
    const month = new Date().toISOString().slice(0, 7);
    let model = 0;
    let worker = 0;
    let sandbox = 0;
    const sources = new Map<
      string,
      { runs: number; model: number; worker: number; sandbox: number }
    >();
    for (const item of db.runs) {
      const estimate = cost(item);
      model += estimate.model.estimatedMicros;
      worker += estimate.worker.estimatedMicros;
      sandbox += estimate.sandbox.estimatedMicros;
      const source = item.scheduled ? "schedule" : item.source || "web";
      const entry = sources.get(source) ?? {
        runs: 0,
        model: 0,
        worker: 0,
        sandbox: 0,
      };
      entry.runs += 1;
      entry.model += estimate.model.estimatedMicros;
      entry.worker += estimate.worker.estimatedMicros;
      entry.sandbox += estimate.sandbox.estimatedMicros;
      sources.set(source, entry);
    }
    return {
      currency: "USD",
      bySource: {
        month,
        sources: [...sources].map(([source, entry]) => ({
          source,
          runs: entry.runs,
          modelEstimatedMicros: entry.model,
          workerEstimatedMicros: entry.worker,
          sandboxEstimatedMicros: entry.sandbox,
        })),
      },
      monthly: {
        month,
        modelEstimatedMicros: model,
        workerEstimatedMicros: worker,
        sandboxEstimatedMicros: sandbox,
      },
      alert: { thresholdCents: db.costAlert, alertedMonth: null },
      modelEstimatedMicros: model,
      workerEstimatedMicros: worker,
      unknownSessions: 0,
      pendingSessions: db.runs.filter((item) => !runFinished(item)).length,
      unknownAttempts: 0,
      pendingAttempts: 0,
      reconciliations: [],
    };
  }

  // Integration sign-in pages connect at once and return to the same
  // callback address the hosted server would use.
  function connect(target: URL): { search: string; hash: string } | undefined {
    const path = target.pathname;
    const agentId = target.searchParams.get("agentId");
    const findingId = target.searchParams.get("findingId");
    if (path === "/api/integrations/github/start") {
      connectGithub();
      const returnTo = target.searchParams.get("returnTo");
      if (!agentId && returnTo === "create-agent")
        return { search: "", hash: "agents/create" };
      if (!agentId && (returnTo === "reviews" || returnTo === "checks"))
        return { search: "", hash: returnTo };
      if (
        !agentId &&
        (returnTo === "repositories" || returnTo === "repositories-agents")
      )
        return {
          search: "?github=repositories",
          hash: returnTo === "repositories-agents" ? "agents" : "findings",
        };
      const search = new URLSearchParams({ github: "connected" });
      if (agentId) search.set("agentId", agentId);
      return {
        search: `?${search}`,
        hash: agentId ? `agent/${agentId}` : "agents",
      };
    }
    if (path === "/api/integrations/linear/start") {
      db.linear.connected = true;
      bump();
      const search = new URLSearchParams({ linear: "connected" });
      if (findingId) search.set("findingId", findingId);
      return {
        search: `?${search}`,
        hash: findingId ? `finding/${findingId}` : "",
      };
    }
    const notification = path.match(
      /^\/api\/integrations\/notifications\/(slack|discord)\/start$/,
    );
    if (notification) {
      const kind = notification[1] as "slack" | "discord";
      const me = target.searchParams.get("choice") === "me";
      db.webhooks = [
        ...db.webhooks.filter((item) => item.kind !== kind),
        {
          kind,
          target: kind === "slack" ? "#qa-alerts" : "#bugs",
          channelName: kind === "slack" ? "qa-alerts" : "bugs",
          workspaceName: "Acme",
          oauthManaged: true,
          ...(me ? { mentionId: "self" } : {}),
          updatedAt: new Date().toISOString(),
          lastDeliveryAt: new Date().toISOString(),
          lastDeliveryStatus: "delivered",
        },
      ];
      bump();
      return {
        search: "?notification=connected",
        hash: agentId ? `agent/${agentId}` : "",
      };
    }
    return undefined;
  }

  return { handle, connect, db };
}

export type DemoServer = ReturnType<typeof createServer>;
