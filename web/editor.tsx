import { useUnsavedChanges } from "./use-unsaved-changes";
import { MODELS } from "../src/models.ts";
import { SettingRoot } from "./ui";
import { useContext as useInline } from "react";
import { InlineId } from "./ui";
import { ReadError, useRead } from "./read-error.tsx";
import {
  creditsOffered,
  ModelNeedsKey,
  SchedulePayment,
  suggestedPayment,
  unpayable,
  type OpenProviderKeys,
} from "./schedule/schedule-key.tsx";
import { agentBrief, MAX_AGENT_BRIEF_LENGTH } from "../src/agent-brief.ts";
import { ProviderKeySelect } from "./provider-key-select.tsx";
import { CliSelection } from "./cli-selection.tsx";
import { ProjectFiles } from "./project-files.tsx";
import { HistorySelect } from "./history.tsx";
import { ApiTokenSelection, SavedApiTokens } from "./api-credentials.tsx";
import {
  COST_LIMIT_FIELD,
  COST_LIMIT_OVERAGE,
  COST_LIMIT_STOP,
  TIME_LIMIT_FIELD,
} from "../src/run-cost-copy.ts";
import {
  useCallback,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Collapsible } from "./ui.tsx";

import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { PlusIcon, TrashIcon } from "./icons.tsx";
import { HTTP_METHODS, isDefaultScope } from "../src/scope-rules.ts";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import { bugAlertEvents, savedAlerts, shownAlerts } from "../src/bug-alerts.ts";
import type {
  Agent,
  ContractExpectation,
  PaymentMethod,
  ProjectInput,
} from "../src/domain.ts";
import { projectRevision } from "../src/project-revision.ts";
import {
  importOpenApi,
  importWorkflow,
  type ImportedContract,
} from "../src/product-contracts.ts";
import type { SoftwarePlan } from "../src/software-plan.ts";
import {
  localDateTimeInput,
  terminalRun,
  suggestedAgentName,
  scopePurposeLabels,
  scopeEffectLabels,
  weekDays,
  type RequestFn,
  type State,
} from "./model.ts";
import { DialogFrame, Disclosure, FilterTabs, NativeSelect } from "./ui.tsx";
import { previewSchedule } from "../src/schedule.ts";
import {
  browserTimeZone,
  cronFor,
  DEFAULT_TIME,
  describeSchedule,
  EVERY_DAY,
  monthlyRunLimit,
  parseCron,
  readSchedule,
  zoneLabel,
  type ScheduleChoice,
  type SimpleSchedule,
} from "./schedule/schedule-form.ts";
import { SimpleScheduleFields } from "./schedule-fields.tsx";
import {
  currentModel,
  DEFAULT_MODEL,
  MODEL_IDS,
  modelProvider,
  modelRates,
  type ModelId,
} from "../src/models.ts";
import { EXECUTIONS, type Execution } from "../src/execution.ts";
import { DEFAULT_TEST, INVESTIGATION_TASK } from "../src/test-defaults.ts";
import {
  projectRepository,
  repositoryUrl,
  writtenTask,
} from "../src/repository-address.ts";
import { editorTitle } from "./editor-title.ts";

export type EditorKind = "setup" | "agent" | "project" | "credential";
export interface EditorState {
  type: EditorKind;
  id?: string;
  copy?: boolean;
  rerun?: Agent;
  /** What a new agent starts with. */
  draft?: { task: string; projectId?: string };
}

type ScopeRow = {
  id: string;
  method: string;
  path: string;
  purpose: "test" | "support";
  effect: "resource" | "session";
};

type Draft = {
  model?: ModelId;
  providerKeyId?: string | null;
  schedulePaymentMethod?: PaymentMethod;
  execution?: Execution;
  connectorId: string;
  projectId: string;
  /** The branch of a repository to read. Empty means its default branch. */
  branch: string;
  projectOrigin: string;
  projectName: string;
  projectNotes: string;
  tokenName: string;
  credentialHosts: string;
  apiCredentials: string[];
  inputFiles: string[];
  allowLocal: boolean;
  keepTestData: boolean;
  mcps: string;
  agentName: string;
  task: string;
  expectations: ContractExpectation[];
  role: string;
  rules: ScopeRow[];
  strictBrowserScope: boolean;
  requireCleanup: boolean;
  additionalOrigins: string;
  mcpTools: string;
  software?: SoftwarePlan;
  maxFindings: string;
  maxMinutes: string;
  maxCostDollars: string;
  scheduled: boolean;
  scheduleType: "interval" | "cron";
  intervalMinutes: string;
  cronExpression: string;
  scheduleTimeZone: string;
  scheduleStartMode: "next" | "now" | "date";
  scheduleStartAt: string;
  scheduleEndAt: string;
  maxScheduledRuns: string;
  maxScheduledMinutes: string;
  maxScheduledCostDollars: string;
  scheduledRunsTotal: number;
  scheduledRuns: number;
  scheduledMonth: string;
  scheduledReservedMinutes: number;
  scheduledCostCapacityCents: number;
  stopOnFinding: boolean;
  notificationEvents: string[];
  scheduleDays: number[];
  scheduleStart: string;
  scheduleEnd: string;
  maxRunsPerMonth: string;
  credentialValue: string;
  credentialKind: string;
  loginUsername: string;
  loginTotpSecret: string;
};

const methods = HTTP_METHODS;
const methodItems = Object.fromEntries(methods.map((value) => [value, value]));
const marker = (text: string, required: boolean): ReactNode => (
  <span className="label-copy">
    {text}
    <small>{required ? "Required" : "Optional"}</small>
  </span>
);

const newRule = (): ScopeRow => ({
  id: crypto.randomUUID(),
  method: "GET",
  path: "/",
  purpose: "test",
  effect: "resource",
});

function draftFor(editor: EditorState, state: State): Draft {
  const project =
    editor.type === "project" && editor.id
      ? state.projects.find((item) => item.id === editor.id)
      : undefined;
  const source =
    editor.type === "agent"
      ? (editor.rerun ?? state.agents.find((agent) => agent.id === editor.id))
      : undefined;
  const rules = (
    source && !isDefaultScope(source.rules) ? source.rules : []
  ).flatMap((rule) =>
    rule.methods.map((method) => ({
      ...rule,
      id: crypto.randomUUID(),
      method,
    })),
  );
  return {
    // A new agent omits its model so the account default applies.
    model: currentModel(source?.model),
    providerKeyId: source?.providerKeyId,
    // A schedule from before this choice pays with a key.
    schedulePaymentMethod:
      source?.schedulePaymentMethod ??
      (!editor.copy && (source?.intervalMinutes || source?.cronExpression)
        ? "customer_key"
        : undefined),
    execution: source?.execution,
    connectorId: source?.connectorId ?? "",
    projectId:
      source?.projectId ??
      editor.draft?.projectId ??
      state.projects[0]?.id ??
      "",
    branch: source?.branch ?? "",
    additionalOrigins: (source?.additionalOrigins ?? []).join("\n"),
    projectOrigin: project?.origin ?? "",
    projectName: project?.name ?? "",
    projectNotes: project?.notes ?? "",
    tokenName: "",
    credentialHosts: "",
    apiCredentials: source?.apiCredentials ?? [],
    inputFiles: source?.inputFiles ?? [],
    allowLocal: project?.allowLocal ?? false,
    keepTestData: project?.testAccount === "dedicated",
    mcps: project?.mcps.length ? JSON.stringify(project.mcps, null, 2) : "",
    agentName: editor.copy
      ? `${source?.name.slice(0, 193) ?? "Agent"} (copy)`
      : (source?.name ?? ""),
    task: source ? agentBrief(source) : (editor.draft?.task ?? ""),
    expectations: source?.expectations ?? [],
    role: source?.role ?? "Customer",
    rules,
    strictBrowserScope: source?.strictBrowserScope ?? false,
    requireCleanup: source ? source.requireCleanup : false,
    mcpTools: source?.mcpTools.join("\n") ?? "",
    software: source?.software,
    maxFindings: String(source?.maxFindings ?? DEFAULT_TEST.maxFindings),
    maxMinutes: String(source?.maxMinutes ?? DEFAULT_TEST.maxMinutes),
    maxCostDollars: source?.maxCostCents
      ? (source.maxCostCents / 100).toFixed(2)
      : (DEFAULT_TEST.maxCostCents / 100).toFixed(2),
    scheduled:
      !editor.copy &&
      Boolean(source?.intervalMinutes || source?.cronExpression),
    scheduleType: source?.cronExpression ? "cron" : "interval",
    intervalMinutes: String(source?.intervalMinutes || 60),
    cronExpression: source?.cronExpression ?? "0 * * * *",
    scheduleTimeZone: source?.scheduleTimeZone ?? "UTC",
    scheduleStartMode: source?.scheduleStartAt ? "date" : "next",
    scheduleStartAt: localDateTimeInput(source?.scheduleStartAt),
    scheduleEndAt: localDateTimeInput(source?.scheduleEndAt),
    maxScheduledRuns: String(source?.maxScheduledRuns ?? ""),
    maxScheduledMinutes: String(source?.maxScheduledMinutes ?? ""),
    maxScheduledCostDollars: source?.maxScheduledCostCents
      ? (source.maxScheduledCostCents / 100).toFixed(2)
      : "",
    scheduledRunsTotal: editor.copy ? 0 : (source?.scheduledRunsTotal ?? 0),
    scheduledRuns: editor.copy ? 0 : (source?.scheduledRuns ?? 0),
    scheduledMonth: editor.copy ? "" : (source?.scheduledMonth ?? ""),
    scheduledReservedMinutes: editor.copy
      ? 0
      : (source?.scheduledReservedMinutes ??
        (source?.scheduledRunsTotal ?? 0) * ((source?.maxMinutes ?? 20) + 10)),
    scheduledCostCapacityCents: editor.copy
      ? 0
      : (source?.scheduledCostCapacityCents ??
        (source?.scheduledRunsTotal ?? 0) * (source?.maxCostCents ?? 0)),
    stopOnFinding: source?.stopOnFinding ?? false,
    notificationEvents: source?.notificationEvents ?? [...bugAlertEvents],
    scheduleDays: source?.scheduleWindow?.days ?? [0, 1, 2, 3, 4, 5, 6],
    scheduleStart: source?.scheduleWindow?.start ?? "00:00",
    scheduleEnd:
      source?.scheduleWindow?.end === "24:00"
        ? "00:00"
        : (source?.scheduleWindow?.end ?? "00:00"),
    maxRunsPerMonth: String(source?.scheduleWindow?.maxRunsPerMonth ?? 30),
    credentialValue: "",
    credentialKind: "login",
    loginUsername: "",
    loginTotpSecret: "",
  };
}

const actionFor = (editor: EditorState) =>
  editor.type === "setup"
    ? "Create agent"
    : editor.type === "project"
      ? editor.id
        ? "Save project"
        : "Add app"
      : editor.type === "credential"
        ? "Save credential"
        : editor.copy
          ? "Create copy"
          : editor.id
            ? "Save settings"
            : "Create agent";

export function EditorDialog({
  openProviderKeys,
  providerKeyDialog,
  editor,
  state,
  request,
  close,
  refresh,
  start,
  notify,
  confirmChoice,
  onCreated,
}: {
  editor: EditorState;
  openProviderKeys: OpenProviderKeys;
  providerKeyDialog: ReactNode;
  state: State;
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
  start: (agent: Agent) => void;
  notify: (message: string) => void;
  confirmChoice: (
    title: string,
    description: string,
    action?: string,
  ) => Promise<boolean>;
  onCreated: (agentId: string) => void;
}) {
  const editingExisting =
    editor.type === "agent" && Boolean(editor.id) && !editor.copy;
  const runActive =
    editingExisting &&
    state.runs.some(
      (run) => run.agentId === editor.id && !terminalRun(run.state),
    );
  const [defaults] = useState(() => draftFor(editor, state));
  const [draft, setDraft] = useState(defaults);
  const inline = useInline(InlineId) === "editor",
    dirty = JSON.stringify(defaults) !== JSON.stringify(draft);

  const selectedModel =
    draft.model ||
    // The account default is only for new agents.
    (!editingExisting && (state.defaultModel as ModelId)) ||
    DEFAULT_MODEL;
  const schedulePayment =
    draft.schedulePaymentMethod ?? suggestedPayment(state, selectedModel);
  // Credits can't pay for every model, so a schedule may have to change to a key.
  const savedSchedulePayment = !draft.scheduled
    ? undefined
    : creditsOffered(state, {
          model: selectedModel,
          execution: draft.execution,
        })
      ? schedulePayment
      : draft.schedulePaymentMethod && "customer_key";
  // A saved agent whose key went away can still be edited on its provider.
  const saved = editingExisting
    ? state.agents.find((item) => item.id === editor.id)
    : undefined;
  const needsKey =
    (editor.type === "agent" || editor.type === "setup") &&
    !(saved && modelProvider(saved.model) === modelProvider(selectedModel)) &&
    unpayable(state, {
      model: selectedModel,
      execution: draft.execution,
      providerKeyId: draft.providerKeyId,
    });
  const rates = modelRates(selectedModel);
  const models = state.allowedModels ?? MODEL_IDS;
  const executions = state.availableExecutions ?? ["openai_hosted"];
  const selectedExecution = draft.execution || "openai_hosted";
  const executionUnavailable = !executions.includes(selectedExecution);
  // The hosted sandbox can't enforce path rules, strict browser scope or
  // required cleanup, so hosted Lux offers them only for local workers. An
  // agent saved with them still shows them so they can be removed.
  const hostedSandbox =
    Boolean(state.hosted) && selectedExecution !== "local_worker";
  const showLimits =
    !hostedSandbox ||
    draft.rules.length > 0 ||
    draft.strictBrowserScope ||
    draft.requireCleanup;
  const [error, setError] = useState("");
  const [scopeError, setScopeError] = useState("");
  const [scopeOpen, setScopeOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [filesBusy, setFilesBusy] = useState(false);
  const [projectOptionsOpen, setProjectOptionsOpen] = useState(
    editor.type === "project" && Boolean(editor.id),
  );
  const [agentOptionsOpen, setAgentOptionsOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(
    Boolean(editor.id || editor.copy || editor.rerun),
  );
  const [contractPreview, setContractPreview] =
    useState<ImportedContract | null>(null);
  const [selectedGoals, setSelectedGoals] = useState<number[]>([]);
  const [contractError, setContractError] = useState("");
  const [workflowName, setWorkflowName] = useState("");
  const [workflowText, setWorkflowText] = useState("");
  const projectItems = useMemo(
    () =>
      Object.fromEntries(
        state.projects.map((project) => [
          project.id,
          // A repository's name already says where it is.
          project.name === projectRepository(project)
            ? project.name
            : project.name && project.name !== project.origin
              ? `${project.name} · ${project.origin}`
              : project.origin,
        ]),
      ),
    [state.projects],
  );
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  // Credentials, files and branches belong to the project they were chosen in.
  const changeProject = (projectId: string) =>
    setDraft((current) => ({
      ...current,
      projectId,
      branch: "",
      // The task that Lux wrote for reading code doesn't fit an app.
      task: current.task.trim() === INVESTIGATION_TASK ? "" : current.task,
      apiCredentials: [],
      inputFiles: [],
    }));
  // An agent that reads a repository has none of the options for apps.
  const project = state.projects.find((item) => item.id === draft.projectId);
  const repository =
    editor.type === "project"
      ? projectRepository({ origin: defaults.projectOrigin })
      : editor.type === "agent" && project
        ? projectRepository(project)
        : undefined;
  const defaultTask = repository ? INVESTIGATION_TASK : DEFAULT_TEST.task;
  // Lux decides what to look for in a repository. Only a task that someone
  // saved through the API is shown, so they can change or clear it.
  const asksTask =
    !repository ||
    (defaults.task !== "" &&
      !!writtenTask(defaults.task, { origin: repositoryUrl(repository) }));
  const updateRule = (id: string, patch: Partial<ScopeRow>) => {
    setScopeError("");
    setDraft((current) => ({
      ...current,
      rules: current.rules.map((rule) =>
        rule.id === id ? { ...rule, ...patch } : rule,
      ),
    }));
  };
  const showContract = (imported: ImportedContract) => {
    setContractPreview(imported);
    setSelectedGoals(
      imported.expectations.slice(0, 100).map((_, index) => index),
    );
    setContractError("");
  };
  const addContractGoals = () => {
    if (!contractPreview || !selectedGoals.length) return;
    const additions = selectedGoals.map(
      (index) => contractPreview.expectations[index]!,
    );
    const keys = new Set(
      additions.map(
        (item) =>
          `${item.source.kind}:${item.source.name}:${item.source.location}`,
      ),
    );
    const retained = draft.expectations.filter(
      (item) =>
        !keys.has(
          `${item.source.kind}:${item.source.name}:${item.source.location}`,
        ),
    );
    if (retained.length + additions.length > 100) {
      setContractError("An agent can have at most 100 contract goals.");
      return;
    }
    if (JSON.stringify([...retained, ...additions]).length > 60_000) {
      setContractError(
        "Contract goals must fit within 60 KB. Select fewer goals.",
      );
      return;
    }
    setDraft((current) => ({
      ...current,
      expectations: [...retained, ...additions],
      rules: [
        ...current.rules,
        ...additions
          .filter(
            (item, index, all) =>
              all.findIndex(
                (other) =>
                  other.method === item.method && other.path === item.path,
              ) === index,
          )
          .filter(
            (item) =>
              !current.rules.some(
                (rule) =>
                  rule.method === item.method &&
                  rule.path === item.path &&
                  rule.purpose === "test",
              ),
          )
          .map((item) => ({
            id: crypto.randomUUID(),
            method: item.method,
            path: item.path,
            purpose: "test" as const,
            effect: "resource" as const,
          })),
      ],
    }));
    setContractPreview(null);
    setScopeOpen(true);
  };

  async function save(runNow: boolean) {
    if (saving || filesBusy) return;
    setSaving(true);
    setError("");
    try {
      if (
        editor.type === "agent" &&
        editor.id &&
        !editor.copy &&
        !editor.rerun
      ) {
        const {
          model: _originalModel,
          providerKeyId: _originalKey,
          execution: _originalExecution,
          maxCostDollars: _originalCost,
          ...original
        } = defaults;
        const { model, providerKeyId, execution, maxCostDollars, ...edited } =
          draft;
        const runtimeChanged =
          model !== defaults.model ||
          providerKeyId !== defaults.providerKeyId ||
          execution !== defaults.execution ||
          maxCostDollars !== defaults.maxCostDollars;
        if (
          JSON.stringify(original) === JSON.stringify(edited) &&
          runtimeChanged
        ) {
          const current = await request<Agent>(`/api/agents/${editor.id}`);
          await request(`/api/agents/${editor.id}`, "PUT", {
            ...current,
            ...(model !== defaults.model ? { model } : {}),
            ...(providerKeyId !== defaults.providerKeyId
              ? { providerKeyId }
              : {}),
            ...(execution !== defaults.execution ? { execution } : {}),
            schedulePaymentMethod: savedSchedulePayment,
            ...(maxCostDollars !== defaults.maxCostDollars
              ? { maxCostCents: Math.round(Number(maxCostDollars) * 100) }
              : {}),
          });
          await refresh();
          close();
          return;
        }
      }
      if (editor.type === "credential") {
        await request(
          `/api/projects/${draft.projectId}/${draft.credentialKind === "login" ? "login-credentials" : "api-tokens"}`,
          "PUT",
          draft.credentialKind === "login"
            ? {
                username: draft.loginUsername,
                password: draft.credentialValue,
                ...(draft.loginTotpSecret.trim()
                  ? { totpSecret: draft.loginTotpSecret }
                  : {}),
              }
            : {
                name: draft.tokenName,
                value: draft.credentialValue,
                hosts: draft.credentialHosts.split(/[,\s]+/).filter(Boolean),
              },
        );
        notify("Credential saved.");
        await refresh();
        close();
        return;
      }
      if (editor.type === "project") {
        const project: ProjectInput = {
          name: draft.projectName,
          origin: draft.projectOrigin,
          notes: draft.projectNotes,
          references: [],
          allowLocal: draft.allowLocal,
          testAccount: draft.keepTestData ? "dedicated" : "shared",
          mcps: draft.mcps ? JSON.parse(draft.mcps) : [],
        };
        const saved = editor.id
          ? state.projects.find((item) => item.id === editor.id)
          : undefined;
        if (saved) {
          const { references: _references, ...changes } = project;
          await request(`/api/projects/${saved.id}`, "PATCH", changes, {
            "if-match": projectRevision(saved),
          });
          notify("Project saved.");
        } else await request("/api/projects", "POST", project);
        await refresh();
        close();
        return;
      }
      const role = draft.role.trim() || defaults.role;
      const maxMinutes = Number(draft.maxMinutes.trim() || defaults.maxMinutes);
      const costText = draft.maxCostDollars.trim();
      if (!/^\d{1,4}(?:\.\d{1,2})?$/.test(costText) || Number(costText) <= 0)
        throw new Error(
          "Enter a projected cost limit above $0 with at most two decimals.",
        );
      const maxCostCents = Math.round(Number(costText) * 100);
      const maxFindings = Number(
        draft.maxFindings.trim() || defaults.maxFindings,
      );
      const intervalMinutes =
        draft.scheduled && draft.scheduleType === "interval"
          ? Number(draft.intervalMinutes)
          : 0;
      const cronExpression =
        draft.scheduled && draft.scheduleType === "cron"
          ? draft.cronExpression.trim()
          : undefined;
      const maxScheduledCostCents = draft.maxScheduledCostDollars
        ? Math.round(Number(draft.maxScheduledCostDollars) * 100)
        : undefined;
      if (
        draft.maxScheduledCostDollars &&
        !/^\d{1,6}(?:\.\d{1,2})?$/.test(draft.maxScheduledCostDollars)
      )
        throw new Error(
          "Enter a schedule cost limit in dollars with at most two decimals.",
        );
      const totalRuns =
        Number(draft.maxScheduledRuns) ||
        Number(cronExpression?.match(/\s+x([1-9]\d{0,3})$/i)?.[1]) ||
        0;
      const visibleRuns = Math.min(
        totalRuns || Number(draft.maxRunsPerMonth),
        Number(draft.maxRunsPerMonth),
      );
      const scheduleChanged =
        editor.type === "setup" ||
        !editor.id ||
        editor.copy ||
        Boolean(editor.rerun) ||
        draft.scheduled !== defaults.scheduled ||
        draft.scheduleType !== defaults.scheduleType ||
        draft.intervalMinutes !== defaults.intervalMinutes ||
        draft.cronExpression !== defaults.cronExpression ||
        draft.scheduleTimeZone !== defaults.scheduleTimeZone ||
        draft.scheduleStartMode !== defaults.scheduleStartMode ||
        draft.scheduleStartAt !== defaults.scheduleStartAt ||
        draft.scheduleEndAt !== defaults.scheduleEndAt ||
        draft.maxScheduledRuns !== defaults.maxScheduledRuns ||
        draft.maxScheduledMinutes !== defaults.maxScheduledMinutes ||
        draft.maxScheduledCostDollars !== defaults.maxScheduledCostDollars ||
        draft.stopOnFinding !== defaults.stopOnFinding ||
        draft.maxRunsPerMonth !== defaults.maxRunsPerMonth ||
        draft.maxMinutes !== defaults.maxMinutes ||
        draft.maxCostDollars !== defaults.maxCostDollars ||
        draft.scheduleStart !== defaults.scheduleStart ||
        draft.scheduleEnd !== defaults.scheduleEnd ||
        draft.scheduleDays.join() !== defaults.scheduleDays.join();
      const simpleSchedule = scheduleChoice(draft);
      const when =
        simpleSchedule.frequency === "hourly"
          ? "every hour"
          : "time" in simpleSchedule
            ? `${describeSchedule(simpleSchedule).replace(/^E/, "e")} ${zoneLabel(draft.scheduleTimeZone)}`
            : cronExpression
              ? `at ${cronExpression} (${draft.scheduleTimeZone})`
              : `at least ${intervalMinutes} minutes apart`;
      if (
        draft.scheduled &&
        scheduleChanged &&
        !(await confirmChoice(
          "Confirm schedule",
          `Run ${when}, ${totalRuns ? `up to ${totalRuns} times in total` : `up to ${visibleRuns} times a month`}. Up to ${visibleRuns * (maxMinutes + 10)} hosted minutes can be reserved ${totalRuns ? "for this schedule" : "each month"}${maxCostCents ? `, with up to $${((visibleRuns * maxCostCents) / 100).toFixed(2)} in per-run cost limits` : ""}.`,
          "Schedule agent",
        ))
      )
        return;
      const scheduleWindow = {
        days: draft.scheduleDays,
        start: draft.scheduleStart,
        end: draft.scheduleEnd === "00:00" ? "24:00" : draft.scheduleEnd,
        maxRunsPerMonth: Number(draft.maxRunsPerMonth),
      };
      const agent = {
        name:
          draft.agentName.trim() ||
          (repository ?? suggestedAgentName(draft.task.trim() || defaultTask)),
        task: draft.task.trim() || defaultTask,
        systemPrompt: "",
        expectations: draft.expectations,
        role,
        strictBrowserScope: draft.strictBrowserScope,
        requireCleanup: draft.requireCleanup,
        ...(repository ? { branch: draft.branch.trim() || null } : {}),
        additionalOrigins: draft.additionalOrigins
          .split(/\r?\n/)
          .map((value) => value.trim())
          .filter(Boolean),
        rules: draft.rules.map(({ method, path, purpose, effect }) => ({
          methods: [method],
          path,
          purpose,
          effect,
        })),
        mcpTools: draft.mcpTools
          .split("\n")
          .map((value) => value.trim())
          .filter(Boolean),
        apiCredentials: draft.apiCredentials,
        inputFiles: draft.inputFiles,
        software: draft.software,
        mode: maxFindings === 1 ? "first" : "coverage",
        model: draft.model,
        providerKeyId: draft.providerKeyId,
        schedulePaymentMethod: savedSchedulePayment,
        execution: draft.execution,
        connectorId:
          draft.execution === "local_worker" && draft.connectorId
            ? draft.connectorId
            : undefined,
        maxFindings,
        maxMinutes,
        maxCostCents,
        intervalMinutes,
        cronExpression,
        scheduleTimeZone: draft.scheduleTimeZone,
        scheduleStartAt:
          draft.scheduled &&
          draft.scheduleType === "interval" &&
          draft.scheduleStartMode === "now"
            ? new Date().toISOString()
            : draft.scheduled &&
                (draft.scheduleStartMode === "date" ||
                  draft.scheduleType === "cron") &&
                draft.scheduleStartAt
              ? new Date(draft.scheduleStartAt).toISOString()
              : undefined,
        scheduleEndAt:
          draft.scheduled && draft.scheduleEndAt
            ? new Date(draft.scheduleEndAt).toISOString()
            : undefined,
        maxScheduledRuns:
          draft.scheduled && draft.maxScheduledRuns
            ? Number(draft.maxScheduledRuns)
            : undefined,
        maxScheduledMinutes:
          draft.scheduled && draft.maxScheduledMinutes
            ? Number(draft.maxScheduledMinutes)
            : undefined,
        maxScheduledCostCents: draft.scheduled
          ? maxScheduledCostCents
          : undefined,
        stopOnFinding: draft.stopOnFinding,
        notificationEvents: draft.notificationEvents,
        scheduleWindow,
      };
      let savedAgent: Agent;
      if (editor.type === "setup") {
        const saved = await request<{ agent: Agent }>("/api/setup", "POST", {
          project: {
            name: draft.projectName,
            origin: draft.projectOrigin,
            notes: draft.projectNotes,
            allowLocal: draft.allowLocal,
            testAccount: draft.keepTestData ? "dedicated" : "shared",
            mcps: [],
          },
          agent,
        });
        savedAgent = saved.agent;
      } else {
        const existingId = editor.copy ? undefined : editor.id;
        savedAgent = await request<Agent>(
          existingId ? `/api/agents/${existingId}` : "/api/agents",
          existingId ? "PUT" : "POST",
          {
            ...agent,
            projectId: draft.projectId,
          },
        );
      }
      await refresh();
      close();
      const created = editor.type === "setup" || !editor.id || editor.copy;
      if (created) window.location.hash = `agent/${savedAgent.id}`;
      if (runNow) start(savedAgent);
      else if (created) onCreated(savedAgent.id);
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : "Could not save.";
      if (message.includes("Add a test path or MCP tool.")) {
        setScopeError(
          "In Limit test scope, add a path with Purpose set to Test." +
            (editor.type === "agent"
              ? " You can also select an MCP tool in Agent options."
              : ""),
        );
        setError("Check the custom scope rules.");
        setScopeOpen(true);
        setOptionsOpen(true);
        requestAnimationFrame(() =>
          document.getElementById("add-rule")?.focus(),
        );
      } else {
        if (/(?:^|; )(?:agent\.)?rules[.:]/.test(message)) {
          setScopeError(message);
          setScopeOpen(true);
          setOptionsOpen(true);
        }
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  }

  useUnsavedChanges(inline && dirty && !saving);
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save(
      (event.nativeEvent as SubmitEvent).submitter?.id === "save-run-editor",
    );
  };
  const openInvalidSection = (event: FormEvent<HTMLFormElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-test-options]")) setOptionsOpen(true);
    if (target.closest("[data-agent-options]")) setAgentOptionsOpen(true);
    if (target.closest("[data-project-options]")) setProjectOptionsOpen(true);
    if (target.closest("#scope-fields")) {
      setScopeOpen(true);
      setScopeError(
        "Enter a path in Limit test scope, or remove the empty rule.",
      );
    }
  };

  return (
    <SettingRoot
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
      disablePointerDismissal={saving}
    >
      <DialogFrame
        id="editor"
        title={editorTitle(editor)}
        onClose={close}
        closeDisabled={saving}
        wide={editor.type === "agent" || editor.type === "setup"}
        footer={
          inline && !dirty ? null : (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={saving}
                onClick={inline ? () => setDraft(defaults) : close}
              >
                {inline ? "Discard" : "Cancel"}
              </Button>
              {!editor.rerun ? (
                <Button
                  id="save-editor"
                  form="editor-form"
                  type="submit"
                  disabled={saving || filesBusy || needsKey}
                >
                  {editor.type === "setup" ||
                  (editor.type === "agent" && !editor.id && !editor.copy)
                    ? "Save without running"
                    : actionFor(editor)}
                </Button>
              ) : null}
              {editor.rerun ||
              editor.type === "setup" ||
              (editor.type === "agent" && (!editor.id || editor.copy)) ? (
                <Button
                  id="save-run-editor"
                  className="primary-action"
                  form="editor-form"
                  type="submit"
                  disabled={saving || filesBusy || needsKey}
                >
                  {editor.rerun ? "Save and run now" : "Start testing"}
                </Button>
              ) : null}
            </>
          )
        }
      >
        <form
          id="editor-form"
          onSubmit={onSubmit}
          onInvalid={openInvalidSection}
        >
          {editor.copy ? (
            <p className="hint">
              The copy uses credentials and connections from the selected
              project. Review its scope before running. History is not copied;
              scheduling starts off.
            </p>
          ) : null}
          {editor.rerun ? (
            <p className="hint">
              This uses the configuration saved with this run. Saving updates
              {` ${editor.rerun.name}`} and checks it before a new run starts.
            </p>
          ) : null}
          {editor.type === "credential" ? (
            <CredentialFields
              request={request}
              draft={draft}
              projectItems={projectItems}
              bounded={state.bounded}
              update={update}
              configured={
                state.savedCredentials?.[draft.projectId]?.includes("login") ??
                false
              }
              removeLogin={async () => {
                if (
                  !(await confirmChoice(
                    "Remove test login?",
                    "New runs will no longer have access to this account.",
                    "Remove test login",
                  ))
                )
                  return;
                try {
                  await request(
                    `/api/projects/${draft.projectId}/login-credentials`,
                    "DELETE",
                  );
                  notify("Test login removed.");
                  close();
                  await refresh();
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : "Could not remove the test login.",
                  );
                }
              }}
            />
          ) : editor.type === "project" ? (
            <>
              <Input
                id="f-origin"
                label={marker(
                  repository ? "Repository" : "Application URL",
                  true,
                )}
                type="url"
                required
                value={draft.projectOrigin}
                onValueChange={(value) => update("projectOrigin", value)}
                placeholder={
                  repository
                    ? "https://github.com/owner/repository"
                    : "https://staging.example.com"
                }
              />
              <ProjectOptions
                repository={Boolean(repository)}
                draft={draft}
                update={update}
                hosted={Boolean(state.hosted && !state.localTargets)}
                setup={false}
                open={projectOptionsOpen}
                setOpen={setProjectOptionsOpen}
              />
            </>
          ) : (
            <>
              {editor.type === "setup" ? (
                <section className="setup-section">
                  <Input
                    id="f-projectOrigin"
                    autoFocus
                    label={marker("Application URL", true)}
                    type="url"
                    required
                    value={draft.projectOrigin}
                    onValueChange={(value) => update("projectOrigin", value)}
                    placeholder="https://staging.example.com"
                  />
                </section>
              ) : state.bounded ? (
                <HistorySelect
                  kind="project"
                  request={request}
                  label="Project"
                  value={draft.projectId}
                  onChange={changeProject}
                  initialItems={projectItems}
                />
              ) : (
                <Select
                  id="f-projectId"
                  label={marker("Project", true)}
                  aria-label="Project"
                  value={draft.projectId || null}
                  onValueChange={(value) => changeProject(String(value ?? ""))}
                  items={projectItems}
                  placeholder="Select project"
                  required
                />
              )}
              {repository ? (
                <Input
                  id="f-branch"
                  label={marker("Branch", false)}
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Default branch"
                  value={draft.branch}
                  onValueChange={(value) => update("branch", value)}
                />
              ) : null}
              {editor.type === "agent" && draft.projectId && !repository ? (
                <ApiTokenSelection
                  projectId={draft.projectId}
                  selected={draft.apiCredentials}
                  request={request}
                  change={(names) => update("apiCredentials", names)}
                />
              ) : null}
              {asksTask ? (
                <section className="setup-section">
                  <InputArea
                    id="f-task"
                    maxLength={MAX_AGENT_BRIEF_LENGTH}
                    autoFocus={editor.type !== "setup"}
                    label={marker(
                      repository ? "What to look for" : "What should Lux test?",
                      false,
                    )}
                    rows={5}
                    value={draft.task}
                    onValueChange={(value) => update("task", value)}
                    placeholder={defaultTask}
                  />
                </section>
              ) : null}
              {state.hosted &&
              editor.type === "agent" &&
              draft.projectId &&
              !repository ? (
                <ProjectFiles
                  key={draft.projectId}
                  projectId={draft.projectId}
                  busy={filesBusy || saving}
                  setBusy={setFilesBusy}
                  selected={draft.inputFiles}
                  request={request}
                  change={(ids) => update("inputFiles", ids)}
                />
              ) : null}
              {state.hosted || editingExisting ? (
                <>
                  <div className="model-pricing">
                    <label className="model-choice">
                      Model
                      <NativeSelect
                        aria-label="Model"
                        aria-describedby="editor-model-rates"
                        value={selectedModel}
                        disabled={saving}
                        onChange={(event) => {
                          const next = event.target.value as ModelId;
                          if (
                            modelProvider(next) !== modelProvider(selectedModel)
                          )
                            update("providerKeyId", null);
                          update("model", next);
                        }}
                      >
                        {!models.includes(selectedModel) ? (
                          <option value={selectedModel} disabled>
                            {MODELS[selectedModel].name} (not allowed by
                            workspace policy)
                          </option>
                        ) : null}
                        {models.map((id) => (
                          <option key={id} value={id}>
                            {MODELS[id].name}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                    <div id="editor-model-rates">
                      <p className="hint">
                        ${rates.input / 1000000} input and $
                        {rates.output / 1000000} output per million tokens.
                      </p>
                      {rates.pricingNote ? (
                        <p className="hint">{rates.pricingNote}.</p>
                      ) : null}
                    </div>
                  </div>
                  {needsKey ? (
                    <ModelNeedsKey
                      state={state}
                      agent={{
                        model: selectedModel,
                        execution: draft.execution,
                      }}
                      open={openProviderKeys}
                      choose={(next) => {
                        update("providerKeyId", null);
                        update("model", next);
                      }}
                    />
                  ) : state.hosted ? (
                    <ProviderKeySelect
                      keys={state.billingKeys}
                      model={selectedModel}
                      value={draft.providerKeyId}
                      change={(value) => update("providerKeyId", value)}
                      request={request}
                      disabled={saving}
                    />
                  ) : null}
                </>
              ) : null}
              {executions.length > 1 || executionUnavailable ? (
                <label className="model-choice">
                  Execution
                  <NativeSelect
                    aria-label="Execution"
                    aria-describedby={
                      executionUnavailable ? "execution-unavailable" : undefined
                    }
                    value={selectedExecution}
                    disabled={saving}
                    onChange={(event) =>
                      update("execution", event.target.value as Execution)
                    }
                  >
                    {executionUnavailable ? (
                      <option value={selectedExecution} disabled>
                        {EXECUTIONS[selectedExecution]} (unavailable)
                      </option>
                    ) : null}
                    {executions.map((id) => (
                      <option key={id} value={id}>
                        {EXECUTIONS[id]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              ) : null}
              {executionUnavailable ? (
                <p id="execution-unavailable" className="hint">
                  {EXECUTIONS[selectedExecution]} is unavailable here. Choose
                  Hosted sandbox to save this agent.
                </p>
              ) : selectedExecution === "local_worker" &&
                !draft.connectorId &&
                state.localTargets ? (
                <p className="hint">
                  Runs in Podman on the computer running this Lux instance.
                </p>
              ) : null}
              {selectedExecution === "local_worker" &&
              state.connectors?.length ? (
                <label>
                  Private connector
                  <NativeSelect
                    aria-label="Private connector"
                    value={draft.connectorId}
                    disabled={saving}
                    onChange={(event) =>
                      update("connectorId", event.target.value)
                    }
                  >
                    <option value="" disabled={!state.localTargets}>
                      {state.localTargets
                        ? "Local Lux worker"
                        : "Select a connector"}
                    </option>
                    {state.connectors
                      .filter(
                        (item) =>
                          !item.revokedAt || item.id === draft.connectorId,
                      )
                      .map((item) => (
                        <option
                          key={item.id}
                          value={item.id}
                          disabled={!!item.revokedAt}
                        >
                          {item.name}
                          {item.revokedAt
                            ? " (revoked)"
                            : item.healthy
                              ? ""
                              : " (offline or needs upgrade)"}
                        </option>
                      ))}
                  </NativeSelect>
                </label>
              ) : null}
              {runActive ? (
                <p className="hint">Changes apply to the next run.</p>
              ) : null}
              <div className="field-row align-start">
                <Input
                  label={marker(TIME_LIMIT_FIELD, false)}
                  type="number"
                  min={1}
                  max={MAX_RUN_MINUTES}
                  placeholder={defaults.maxMinutes}
                  value={draft.maxMinutes}
                  onValueChange={(value) => update("maxMinutes", value)}
                />
                <Input
                  id="f-maxCostDollars"
                  label={COST_LIMIT_FIELD}
                  type="number"
                  min={0.01}
                  max={1000}
                  step={0.01}
                  value={draft.maxCostDollars}
                  disabled={saving}
                  onValueChange={(value) => update("maxCostDollars", value)}
                  description={
                    <>
                      {/* One sentence per line keeps each line's contrast measurable. */}
                      <span className="budget-consequence">
                        {COST_LIMIT_STOP}
                      </span>
                      <span className="budget-consequence">
                        {COST_LIMIT_OVERAGE}
                      </span>
                    </>
                  }
                />
              </div>
              <Collapsible.Root
                open={optionsOpen}
                onOpenChange={setOptionsOpen}
                data-test-options
              >
                <Collapsible.DefaultTrigger>
                  More options
                </Collapsible.DefaultTrigger>
                <Collapsible.DefaultPanel className="options-panel" keepMounted>
                  {state.hosted &&
                  !repository &&
                  (!draft.software || draft.software.clis?.length) ? (
                    <CliSelection
                      value={draft.software}
                      change={(software) => update("software", software)}
                    />
                  ) : null}
                  <section className="setup-section">
                    <Input
                      id={editor.type === "setup" ? "f-agentName" : "f-name"}
                      label={marker("Agent name", false)}
                      maxLength={200}
                      value={draft.agentName}
                      onValueChange={(value) => update("agentName", value)}
                      placeholder={
                        repository ??
                        suggestedAgentName(draft.task.trim() || defaultTask)
                      }
                    />
                    {repository ? null : (
                      <>
                        <Collapsible.Root>
                          <Collapsible.DefaultTrigger>
                            Import product contract
                          </Collapsible.DefaultTrigger>
                          <Collapsible.DefaultPanel
                            className="options-panel"
                            keepMounted
                          >
                            <p className="hint">
                              Import OpenAPI JSON or YAML, or enter a workflow
                              with explicit scope, goal, and expected result.
                              Requests use the project URL.
                            </p>
                            <label htmlFor="contract-file">OpenAPI file</label>
                            {/* design-system: native input: Kumo has no file picker. */}
                            <input
                              id="contract-file"
                              type="file"
                              accept=".json,.yaml,.yml,application/json,text/yaml"
                              onChange={(event) => {
                                const file = event.target.files?.[0];
                                if (!file) return;
                                if (file.size > 1_000_000) {
                                  setContractError(
                                    "The OpenAPI file must be at most 1 MB.",
                                  );
                                  return;
                                }
                                void file
                                  .text()
                                  .then((text) =>
                                    showContract(
                                      importOpenApi(text, file.name),
                                    ),
                                  )
                                  .catch((cause) => {
                                    setContractPreview(null);
                                    setContractError(
                                      cause instanceof Error
                                        ? cause.message
                                        : "Could not read the OpenAPI file.",
                                    );
                                  });
                              }}
                            />
                            <Input
                              label="Workflow source name"
                              maxLength={200}
                              value={workflowName}
                              onValueChange={setWorkflowName}
                              placeholder="Account sign-in guide"
                            />
                            <InputArea
                              label="Documented workflow"
                              rows={5}
                              value={workflowText}
                              onValueChange={setWorkflowText}
                              placeholder={
                                "Scope: POST /session\nGoal: Sign in with the test account\nExpected: HTTP 200 and a session cookie"
                              }
                            />
                            <Button
                              type="button"
                              variant="secondary"
                              onClick={() => {
                                try {
                                  showContract(
                                    importWorkflow(workflowText, workflowName),
                                  );
                                } catch (cause) {
                                  setContractPreview(null);
                                  setContractError(
                                    cause instanceof Error
                                      ? cause.message
                                      : "Could not read the workflow.",
                                  );
                                }
                              }}
                            >
                              Preview workflow goals
                            </Button>
                            {contractError ? (
                              <p className="form-error" role="alert">
                                {contractError}
                              </p>
                            ) : null}
                            {contractPreview ? (
                              <div className="contract-goals">
                                <h4>
                                  {contractPreview.expectations.length} goals
                                  found
                                </h4>
                                {contractPreview.expectations.length > 100 ? (
                                  <p className="hint">
                                    The first 100 goals are selected. Select up
                                    to 100 for one agent.
                                  </p>
                                ) : null}
                                {contractPreview.expectations.map(
                                  (item, index) => (
                                    <Checkbox
                                      key={`${item.source.location}-${index}`}
                                      label={`${item.method} ${item.path}: ${item.goal}. ${item.expected} Source: ${item.source.name}, ${item.source.location}`}
                                      checked={selectedGoals.includes(index)}
                                      onCheckedChange={(checked) =>
                                        setSelectedGoals((current) =>
                                          checked
                                            ? [...current, index]
                                            : current.filter(
                                                (value) => value !== index,
                                              ),
                                        )
                                      }
                                    />
                                  ),
                                )}
                                <Button
                                  type="button"
                                  disabled={!selectedGoals.length}
                                  onClick={addContractGoals}
                                >
                                  Add selected goals
                                </Button>
                              </div>
                            ) : null}
                            {draft.expectations.length ? (
                              <div className="contract-goals">
                                <h4>Saved goals</h4>
                                {draft.expectations.map((item, index) => (
                                  <div
                                    className="contract-goal"
                                    key={`${item.source.name}-${item.source.location}-${index}`}
                                  >
                                    <p>
                                      <strong>
                                        {item.method} {item.path}: {item.goal}
                                      </strong>
                                      <br />
                                      {item.expected}
                                      <br />
                                      <small>
                                        Source: {item.source.name},{" "}
                                        {item.source.location}
                                      </small>
                                    </p>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      aria-label={`Remove goal ${item.goal}`}
                                      onClick={() =>
                                        update(
                                          "expectations",
                                          draft.expectations.filter(
                                            (_, position) => position !== index,
                                          ),
                                        )
                                      }
                                    >
                                      Remove
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </Collapsible.DefaultPanel>
                        </Collapsible.Root>
                        <p className="hint">
                          {draft.rules.length
                            ? "Custom scope rules apply."
                            : "Lux can test any page or endpoint on this domain."}
                        </p>
                        <Collapsible.Root
                          open={scopeOpen}
                          onOpenChange={setScopeOpen}
                        >
                          <Collapsible.DefaultTrigger>
                            {showLimits
                              ? "Limit test scope"
                              : "Other approved sites"}{" "}
                            <small>Optional</small>
                          </Collapsible.DefaultTrigger>
                          <Collapsible.DefaultPanel
                            className="options-panel"
                            keepMounted
                          >
                            <InputArea
                              label="Additional approved origins"
                              rows={3}
                              value={draft.additionalOrigins}
                              onValueChange={(value) =>
                                update("additionalOrigins", value)
                              }
                              description="One URL per line. These sites can receive the test credentials."
                            />
                            {showLimits ? (
                              <>
                                <Checkbox
                                  label="Apply these limits to images, scripts, and other page requests"
                                  checked={draft.strictBrowserScope}
                                  onCheckedChange={(value) =>
                                    update("strictBrowserScope", value)
                                  }
                                />
                                <Checkbox
                                  label="Require a cleanup plan before changing app data"
                                  checked={draft.requireCleanup}
                                  onCheckedChange={(value) =>
                                    update("requireCleanup", value)
                                  }
                                />
                                <p className="hint">
                                  Public images and scripts can load outside
                                  these limits by default.
                                </p>
                                <ScopeEditor
                                  rules={draft.rules}
                                  error={scopeError}
                                  updateRule={updateRule}
                                  add={() => {
                                    setScopeError("");
                                    update("rules", [
                                      ...draft.rules,
                                      newRule(),
                                    ]);
                                  }}
                                  remove={(id) => {
                                    setScopeError("");
                                    update(
                                      "rules",
                                      draft.rules.filter(
                                        (rule) => rule.id !== id,
                                      ),
                                    );
                                  }}
                                />
                              </>
                            ) : null}
                          </Collapsible.DefaultPanel>
                        </Collapsible.Root>
                      </>
                    )}
                  </section>
                  {editor.type === "setup" ? (
                    <ProjectOptions
                      draft={draft}
                      update={update}
                      hosted={Boolean(state.hosted && !state.localTargets)}
                      setup
                      open={projectOptionsOpen}
                      setOpen={setProjectOptionsOpen}
                    />
                  ) : null}
                  <ScheduleSettings draft={draft} update={update}>
                    {draft.scheduled && !needsKey ? (
                      <SchedulePayment
                        state={state}
                        model={selectedModel}
                        execution={draft.execution}
                        method={schedulePayment}
                        choose={(method) =>
                          update("schedulePaymentMethod", method)
                        }
                        maxCostDollars={draft.maxCostDollars}
                        selected={draft.providerKeyId}
                        open={openProviderKeys}
                      />
                    ) : null}
                  </ScheduleSettings>
                  <section className="setup-section">
                    <Checkbox.Group
                      legend="Send notifications for"
                      value={shownAlerts(draft.notificationEvents)}
                      onValueChange={(values) =>
                        update("notificationEvents", savedAlerts(values))
                      }
                    >
                      <Checkbox.Item
                        value="finding.confirmed"
                        label="Bugs found"
                      />
                      <Checkbox.Item value="run.failed" label="Failed runs" />
                      <Checkbox.Item value="run.thread" label="Run threads" />
                      <Checkbox.Item
                        value="schedule.completed"
                        label="Schedule completion"
                      />
                    </Checkbox.Group>
                    <p className="hint">
                      Send run updates to threads in connected Slack and Discord
                      channels. Slack needs a connected account. A webhook URL
                      alone sends alerts.
                    </p>
                  </section>
                  <AgentOptions
                    defaults={defaults}
                    draft={draft}
                    update={update}
                    includeMcp={editor.type !== "setup"}
                    repository={Boolean(repository)}
                    open={agentOptionsOpen}
                    setOpen={setAgentOptionsOpen}
                  />
                </Collapsible.DefaultPanel>
              </Collapsible.Root>
            </>
          )}
          {error ? (
            <p
              id="form-error"
              className="form-error"
              role="alert"
              ref={showError}
            >
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
      {providerKeyDialog}
    </SettingRoot>
  );
}

// A long form scrolls under its buttons, so a failed save must bring its reason
// into view. Each save clears the error first, so a repeat shows it again.
const showError = (error: HTMLElement | null) =>
  error?.scrollIntoView({ block: "nearest" });

function CredentialFields({
  bounded,
  request,
  draft,
  projectItems,
  update,
  configured,
  removeLogin,
}: {
  request: RequestFn;
  bounded?: boolean;
  draft: Draft;
  projectItems: Record<string, string>;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  configured: boolean;
  removeLogin: () => Promise<void>;
}) {
  const [loginConfigured, setLoginConfigured] = useState(configured);
  const readLogin = useCallback(
    async (signal: AbortSignal) => {
      if (!bounded || !draft.projectId) return;
      setLoginConfigured(false);
      const status = await request<{ configured: boolean }>(
        `/api/projects/${draft.projectId}/login-credentials`,
      );
      if (!signal.aborted) setLoginConfigured(status.configured);
    },
    [bounded, draft.projectId, request],
  );
  const statusError = useRead(readLogin, "Cannot load saved login status.");
  return (
    <>
      {statusError ? <ReadError {...statusError} /> : null}
      {bounded ? (
        <HistorySelect
          kind="project"
          request={request}
          label="Project"
          value={draft.projectId}
          onChange={(value) => {
            update("projectId", value);
            update("credentialValue", "");
            update("loginUsername", "");
          }}
          initialItems={projectItems}
        />
      ) : (
        <Select
          id="f-projectId"
          label={marker("Project", true)}
          aria-label="Project"
          value={draft.projectId}
          onValueChange={(value) => {
            update("projectId", String(value ?? ""));
            update("credentialValue", "");
            update("loginUsername", "");
          }}
          items={projectItems}
          required
        />
      )}
      <Select
        label={marker("Credential type", true)}
        aria-label="Credential type"
        value={draft.credentialKind}
        onValueChange={(value) => {
          update("credentialKind", String(value));
          update("credentialValue", "");
        }}
        items={{
          login: "Test login",
          api: "API token",
        }}
      />
      {draft.credentialKind === "login" ? (
        <>
          <p>
            {loginConfigured
              ? "A test login is saved. Enter both fields to replace it."
              : "No test login is saved."}
          </p>
          <Input
            label={marker("Test username", true)}
            value={draft.loginUsername}
            required
            maxLength={320}
            autoComplete="off"
            onValueChange={(value) => update("loginUsername", value)}
          />
          <Input
            label={marker("Test password", true)}
            value={draft.credentialValue}
            required
            type="password"
            maxLength={1024}
            autoComplete="new-password"
            onValueChange={(value) => update("credentialValue", value)}
          />
          <Input
            label={marker("Authenticator setup key", false)}
            value={draft.loginTotpSecret}
            type="password"
            maxLength={1024}
            autoComplete="off"
            onValueChange={(value) => update("loginTotpSecret", value)}
          />
          <p className="hint">
            Values are encrypted and are never shown after saving. In the
            assignment, use {"{{login:username}}"}, {"{{login:password}}"} and,
            for a two-factor code, {"{{login:totp}}"}. Login still needs a
            session scope rule. Stop project runs and wait for cleanup before
            replacing or removing this login.
          </p>
          {loginConfigured ? (
            <Button
              type="button"
              variant="secondary-destructive"
              onClick={() => void removeLogin()}
            >
              Remove test login
            </Button>
          ) : null}
        </>
      ) : (
        <>
          <Input
            label={marker("Token name", true)}
            required
            value={draft.tokenName}
            onValueChange={(value) => update("tokenName", value)}
            placeholder="GitHub test repo"
          />
          <SavedApiTokens
            projectId={draft.projectId}
            request={request}
            select={(name, hosts) => {
              update("tokenName", name);
              update("credentialHosts", hosts.join(", "));
              update("credentialValue", "");
            }}
          />
          <Input
            label="Allowed API hosts"
            required
            value={draft.credentialHosts}
            onValueChange={(value) => update("credentialHosts", value)}
            placeholder="api.github.com"
          />
          <Input
            id="f-value"
            label={marker("Credential value", true)}
            type="password"
            required
            autoComplete="off"
            maxLength={12000}
            value={draft.credentialValue}
            onValueChange={(value) => update("credentialValue", value)}
          />
        </>
      )}
    </>
  );
}

function ProjectOptions({
  draft,
  update,
  hosted,
  setup,
  repository = false,
  open,
  setOpen,
}: {
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  hosted: boolean;
  setup: boolean;
  repository?: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} data-project-options>
      <Collapsible.DefaultTrigger>
        Project options <small>Optional</small>
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="options-panel">
        <Input
          id="f-projectName"
          label={marker("Project name", false)}
          maxLength={200}
          value={draft.projectName}
          onValueChange={(value) => update("projectName", value)}
          placeholder={`Defaults to the ${repository ? "repository" : "application URL"}`}
        />
        <InputArea
          id="f-projectNotes"
          label={marker("Expected behavior", false)}
          rows={3}
          value={draft.projectNotes}
          onValueChange={(value) => update("projectNotes", value)}
          placeholder="Invalid login credentials must return 401."
          description="Use this only when every agent in the project needs the same result."
        />
        {!hosted && !repository ? (
          <Checkbox
            label="Allow this target on a local or private network (optional)"
            checked={draft.allowLocal}
            onCheckedChange={(value) => update("allowLocal", value)}
          />
        ) : null}
        {repository ? null : (
          <Checkbox
            label="Agents may keep the test data they create"
            checked={draft.keepTestData}
            onCheckedChange={(value) => update("keepTestData", value)}
          />
        )}
        {!setup && !repository ? (
          <InputArea
            label={marker("MCP connections", false)}
            rows={4}
            value={draft.mcps}
            onValueChange={(value) => update("mcps", value)}
            placeholder='[{"name":"logs","url":"https://example.com/mcp","tools":["search"],"readOnlyTools":["search"],"apiToken":"Logs token"}]'
            description="JSON array. Only explicitly permitted read tools can run."
          />
        ) : null}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function ScopeEditor({
  rules,
  error,
  updateRule,
  add,
  remove,
}: {
  rules: ScopeRow[];
  error: string;
  updateRule: (id: string, patch: Partial<ScopeRow>) => void;
  add: () => void;
  remove: (id: string) => void;
}) {
  return (
    <fieldset
      id="scope-fields"
      className="scope-editor"
      aria-invalid={Boolean(error)}
      aria-describedby="scope-error"
    >
      <legend>{marker("Scope rules", false)}</legend>
      <div className="scope-head" aria-hidden="true">
        <span>Method</span>
        <span>Path</span>
        <span />
      </div>
      <div id="scope-rules">
        {rules.map((rule) => (
          <div className="scope-row" key={rule.id}>
            <Select
              aria-label="Request method"
              value={rule.method}
              onValueChange={(value) =>
                updateRule(rule.id, { method: String(value) })
              }
              items={methodItems}
            />
            <Input
              aria-label="Request path"
              required
              value={rule.path}
              onValueChange={(value) => updateRule(rule.id, { path: value })}
              placeholder="/login"
            />
            <Collapsible.Root
              className="scope-options"
              defaultOpen={
                rule.purpose !== "test" || rule.effect !== "resource"
              }
            >
              <Collapsible.DefaultTrigger>Options</Collapsible.DefaultTrigger>
              <Collapsible.DefaultPanel className="options-panel">
                <Select
                  label="Purpose"
                  aria-label="Scope purpose"
                  value={rule.purpose}
                  onValueChange={(value) =>
                    updateRule(rule.id, {
                      purpose: value as ScopeRow["purpose"],
                    })
                  }
                  items={scopePurposeLabels}
                />
                <Select
                  label="Write effect"
                  aria-label="Write effect"
                  value={rule.effect}
                  onValueChange={(value) =>
                    updateRule(rule.id, { effect: value as ScopeRow["effect"] })
                  }
                  items={scopeEffectLabels}
                />

                <p className="hint">
                  Support allows setup. Session is for login or logout writes
                  only. Enable cleanup registration above to require it for
                  resource writes.
                </p>
              </Collapsible.DefaultPanel>
            </Collapsible.Root>
            <Button
              type="button"
              variant="ghost"
              shape="square"
              icon={<TrashIcon />}
              aria-label="Remove scope rule"
              onClick={() => remove(rule.id)}
            />
          </div>
        ))}
      </div>
      <Button
        id="add-rule"
        type="button"
        variant="secondary"
        icon={<PlusIcon />}
        onClick={add}
      >
        Add scope rule
      </Button>
      <p id="scope-error" className="form-error" role="alert" hidden={!error}>
        {error}
      </p>
      <p className="hint">
        Remove all rules to allow all paths and HTTP methods on the project’s
        domain.
      </p>
    </fieldset>
  );
}

function SchedulePreview({ draft }: { draft: Draft }) {
  try {
    const count = 4;
    const times = previewSchedule(
      {
        intervalMinutes:
          draft.scheduleType === "cron" ? 0 : Number(draft.intervalMinutes),
        cronExpression:
          draft.scheduleType === "cron" ? draft.cronExpression : undefined,
        scheduleTimeZone: draft.scheduleTimeZone,
        scheduleStartAt:
          draft.scheduleType === "interval" && draft.scheduleStartMode === "now"
            ? new Date().toISOString()
            : draft.scheduleStartAt
              ? new Date(draft.scheduleStartAt).toISOString()
              : undefined,
        scheduleEndAt: draft.scheduleEndAt
          ? new Date(draft.scheduleEndAt).toISOString()
          : undefined,
        maxScheduledRuns: draft.maxScheduledRuns
          ? Number(draft.maxScheduledRuns)
          : undefined,
        maxScheduledMinutes: draft.maxScheduledMinutes
          ? Number(draft.maxScheduledMinutes)
          : undefined,
        maxScheduledCostCents: draft.maxScheduledCostDollars
          ? Math.round(Number(draft.maxScheduledCostDollars) * 100)
          : undefined,
        maxMinutes: Number(draft.maxMinutes),
        maxCostCents: draft.maxCostDollars
          ? Math.round(Number(draft.maxCostDollars) * 100)
          : 100,
        scheduledRunsTotal: draft.scheduledRunsTotal,
        scheduledRuns: draft.scheduledRuns,
        scheduledMonth: draft.scheduledMonth,
        scheduledReservedMinutes: draft.scheduledReservedMinutes,
        scheduledCostCapacityCents: draft.scheduledCostCapacityCents,
        scheduleWindow: {
          days: draft.scheduleDays,
          start: draft.scheduleStart,
          end: draft.scheduleEnd === "00:00" ? "24:00" : draft.scheduleEnd,
          maxRunsPerMonth: Number(draft.maxRunsPerMonth),
        },
      },
      Date.now(),
      count,
    );
    return (
      <p className="hint">
        Next planned runs:{" "}
        {times.length
          ? times.map((time) => new Date(time).toLocaleString()).join(" · ")
          : "None before the end date"}
        . Missed times are skipped.
      </p>
    );
  } catch {
    return (
      <p className="hint">Enter a valid schedule to see the next run times.</p>
    );
  }
}

// The simple choice a draft shows. A reserved-minutes budget has no simple
// control, so a schedule with one stays custom and keeps the field visible.
function scheduleChoice(draft: Draft): ScheduleChoice {
  return draft.scheduled && draft.maxScheduledMinutes
    ? { frequency: "custom" }
    : readSchedule({
        ...draft,
        maxRunsPerMonth: Number(draft.maxRunsPerMonth),
      });
}

function ScheduleSettings({
  draft,
  update,
  children,
}: {
  children: React.ReactNode;
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
}) {
  // Choosing Custom shows the full controls even when the current schedule
  // also fits a simple one, so the choice does not flip back on its own.
  const [custom, setCustom] = useState(
    () => scheduleChoice(draft).frequency === "custom",
  );
  const choice: ScheduleChoice = custom
    ? { frequency: "custom" }
    : scheduleChoice(draft);
  const simple =
    choice.frequency === "off" || choice.frequency === "custom"
      ? undefined
      : choice;
  const choose = (schedule: SimpleSchedule) => {
    setCustom(false);
    update("scheduled", true);
    update("scheduleType", "cron");
    update("cronExpression", cronFor(schedule));
    update("maxRunsPerMonth", String(monthlyRunLimit(schedule)));
    // A simple schedule starts at its next time. Earlier start dates and
    // reserved-minute budgets belong to custom schedules.
    update("scheduleStartMode", "next");
    update("scheduleStartAt", "");
    update("maxScheduledMinutes", "");
  };
  const pick = (frequency: ScheduleChoice["frequency"]) => {
    if (frequency === "off") {
      setCustom(false);
      update("scheduled", false);
      return;
    }
    if (frequency === "custom") {
      setCustom(true);
      update("scheduled", true);
      return;
    }
    // Keep the chosen time and days when switching between simple options.
    const parsed = draft.scheduled
      ? parseCron(draft.cronExpression)
      : undefined;
    const time = parsed?.time ?? DEFAULT_TIME;
    const days =
      frequency === "weekly"
        ? parsed?.frequency === "weekly"
          ? parsed.days
          : [1, 2, 3, 4, 5]
        : EVERY_DAY;
    if (!draft.scheduled && draft.scheduleTimeZone === "UTC")
      update("scheduleTimeZone", browserTimeZone());
    choose({ frequency, days, time });
  };
  return (
    <section className="setup-section" data-schedule>
      <div className="schedule-frequency">
        <span id="schedule-frequency-label">How often</span>
        <FilterTabs
          label="How often"
          variant="pills"
          value={choice.frequency}
          onChange={pick}
          options={[
            ["off", "Off"],
            ["hourly", "Hourly"],
            ["daily", "Daily"],
            ["weekly", "Weekly"],
            ["custom", "Custom"],
          ]}
        />
      </div>
      {children}
      {simple ? (
        <SimpleScheduleFields
          draft={draft}
          schedule={simple}
          choose={choose}
          setTimeZone={(zone) => update("scheduleTimeZone", zone)}
        />
      ) : null}
      {choice.frequency === "custom" ? (
        <CustomScheduleFields draft={draft} update={update} />
      ) : null}
      {draft.scheduled ? (
        <Disclosure label="End date and limits">
          <div className="schedule-limits">
            <Input
              label="End date and time"
              type="datetime-local"
              value={draft.scheduleEndAt}
              onValueChange={(value) => update("scheduleEndAt", value)}
            />
            <Input
              label="Stop after this many runs"
              type="number"
              min={1}
              max={1000}
              value={draft.maxScheduledRuns}
              onValueChange={(value) => update("maxScheduledRuns", value)}
            />
            <Input
              label="Total cost limit for this schedule (USD)"
              type="number"
              min={0.01}
              step={0.01}
              value={draft.maxScheduledCostDollars}
              onValueChange={(value) =>
                update("maxScheduledCostDollars", value)
              }
            />
            <Checkbox.Group
              legend="Stop condition"
              value={draft.stopOnFinding ? ["finding"] : []}
              onValueChange={(values) =>
                update("stopOnFinding", values.includes("finding"))
              }
            >
              <Checkbox.Item
                value="finding"
                label="Stop after an issue report"
              />
            </Checkbox.Group>
          </div>
        </Disclosure>
      ) : null}
    </section>
  );
}

// The full interval and cron controls, for schedules the simple ones cannot show.
function CustomScheduleFields({
  draft,
  update,
}: {
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
}) {
  const frequency = draft.scheduleType === "cron" ? "cron" : "interval";
  return (
    <>
      <Select
        label="Repeat by"
        value={frequency}
        onValueChange={(value) =>
          update("scheduleType", value === "cron" ? "cron" : "interval")
        }
        items={{ cron: "Cron expression", interval: "Interval" }}
      />
      {frequency === "cron" ? (
        <>
          <Input
            id="f-cronExpression"
            label="Cron expression (five fields)"
            required
            value={draft.cronExpression}
            onValueChange={(value) => update("cronExpression", value)}
          />
          <Input
            label="Time zone"
            required
            value={draft.scheduleTimeZone}
            onValueChange={(value) => update("scheduleTimeZone", value)}
          />
          <p className="hint">
            Example: 0 9 * * 1-5 runs at 9:00 on weekdays. Add x4 to stop after
            four scheduled attempts.
          </p>
        </>
      ) : null}
      {frequency === "interval" ? (
        <Input
          id="f-intervalMinutes"
          label="Minimum interval (minutes)"
          type="number"
          min={1}
          max={10080}
          required
          value={draft.intervalMinutes}
          onValueChange={(value) => update("intervalMinutes", value)}
        />
      ) : null}
      <Input
        label="Maximum scheduled runs per month"
        type="number"
        min={1}
        max={1000}
        required
        value={draft.maxRunsPerMonth}
        onValueChange={(value) => update("maxRunsPerMonth", value)}
      />
      {frequency !== "cron" ? (
        <Select
          label="First run"
          value={draft.scheduleStartMode}
          onValueChange={(value) =>
            update("scheduleStartMode", value as Draft["scheduleStartMode"])
          }
          items={{
            next: "After the first interval",
            now: "As soon as possible",
            date: "At a chosen date and time",
          }}
        />
      ) : null}
      {draft.scheduleStartMode === "date" || frequency === "cron" ? (
        <Input
          label="Start date and time"
          type="datetime-local"
          value={draft.scheduleStartAt}
          onValueChange={(value) => update("scheduleStartAt", value)}
        />
      ) : null}
      {draft.maxScheduledMinutes ? (
        <Input
          label="Schedule budget in reserved minutes"
          type="number"
          min={1}
          value={draft.maxScheduledMinutes}
          onValueChange={(value) => update("maxScheduledMinutes", value)}
        />
      ) : null}
      <SchedulePreview draft={draft} />
      {frequency !== "cron" ? (
        <Disclosure label="Choose days and times">
          <Checkbox.Group
            className="schedule-days"
            legend="Schedule days (UTC)"
            value={draft.scheduleDays.map(String)}
            onValueChange={(values) =>
              update("scheduleDays", values.map(Number))
            }
          >
            {weekDays.map((day, index) => (
              <Checkbox.Item key={day} value={String(index)} label={day} />
            ))}
          </Checkbox.Group>
          <div className="field-row">
            <Input
              label="Start time (UTC)"
              type="time"
              required
              value={draft.scheduleStart}
              onValueChange={(value) => update("scheduleStart", value)}
            />
            <Input
              label="End time (UTC)"
              type="time"
              required
              value={draft.scheduleEnd}
              onValueChange={(value) => update("scheduleEnd", value)}
            />
          </div>
          <p className="hint">An end time of 00:00 means the end of the day.</p>
        </Disclosure>
      ) : null}
    </>
  );
}

function AgentOptions({
  defaults,
  draft,
  update,
  includeMcp,
  repository,
  open,
  setOpen,
}: {
  repository: boolean;
  defaults: Draft;
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  includeMcp: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} data-agent-options>
      <Collapsible.DefaultTrigger>
        Agent options <small>Optional</small>
      </Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel
        className="options-panel"
        keepMounted
        onTransitionEnd={(event) => {
          if (
            event.target !== event.currentTarget ||
            event.propertyName !== "height"
          )
            return;
          const input =
            event.currentTarget.querySelector<HTMLInputElement>(
              "input:invalid",
            );
          if (input && input === document.activeElement)
            requestAnimationFrame(() =>
              input.scrollIntoView({ block: "center" }),
            );
        }}
      >
        {repository ? null : (
          <Input
            label={marker("User role", false)}
            placeholder={defaults.role}
            value={draft.role}
            onValueChange={(value) => update("role", value)}
          />
        )}
        <Input
          label={marker("Maximum findings", false)}
          type="number"
          min={1}
          max={50}
          placeholder={defaults.maxFindings}
          value={draft.maxFindings}
          onValueChange={(value) => update("maxFindings", value)}
        />
        {includeMcp && !repository ? (
          <InputArea
            label={marker("MCP tool scope", false)}
            rows={2}
            value={draft.mcpTools}
            onValueChange={(value) => update("mcpTools", value)}
            description="One connection and tool per line. Select only tools configured for the project."
          />
        ) : null}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
