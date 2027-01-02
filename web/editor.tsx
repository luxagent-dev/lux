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
import { ProjectFiles, useProjectFiles } from "./project-files.tsx";
import { AgentAlerts, alertSummary, useAlertPlaces } from "./agent-alerts.tsx";
import {
  ContractGoals,
  emptyContractImport,
  type ContractImport,
} from "./contract-goals.tsx";
import { countOf, EditorSetting, lines } from "./editor-setting.tsx";
import { RunLimitsRow } from "./run-limits-row.tsx";
import { Input as TextField, InputArea as TaskArea } from "./arc/field.tsx";
import { Select as ProjectSelect } from "./arc/select.tsx";
import { keepPage } from "./leave.ts";
import { HistorySelect } from "./history.tsx";
import {
  ApiTokenSelection,
  SavedApiTokens,
  useApiTokens,
} from "./api-credentials.tsx";
import {
  useCallback,
  useEffect,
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
import { settingsAdvice, suggestedCostCents } from "../src/run-advice.ts";
import { cliLabel } from "../src/cli-catalog.ts";
import { bugAlertEvents, shownAlerts } from "../src/bug-alerts.ts";
import type {
  Agent,
  ContractExpectation,
  PaymentMethod,
  ProjectInput,
} from "../src/domain.ts";
import { projectRevision } from "../src/project-revision.ts";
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
import { Disclosure, FilterTabs, NativeSelect } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { previewSchedule } from "../src/schedule.ts";
import {
  browserTimeZone,
  cronFor,
  DEFAULT_TIME,
  describeCron,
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
  supportsCredits,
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

// The role Lux saves when nobody writes one.
const DEFAULT_ROLE = "Customer";
const defaultModel = (state: State) =>
  (state.defaultModel as ModelId | undefined) || DEFAULT_MODEL;
const isCost = (text: string) =>
  /^\d{1,4}(?:\.\d{1,2})?$/.test(text.trim()) && Number(text) > 0;
const isWhole = (text: string, max: number) =>
  /^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= max;

const goalKey = ({ source }: ContractExpectation) =>
  `${source.kind}:${source.name}:${source.location}`;
const takeFocus = (element: HTMLElement | null) => element?.focus();

/** What a setting's own fields refuse. They are not in the form. */
function settingProblem(draft: Draft) {
  const problem = (setting: string, message: string) => ({ setting, message });
  if (draft.scheduled) {
    if (draft.scheduleType === "cron") {
      if (!draft.cronExpression.trim())
        return problem("schedule", "Enter a cron expression.");
      if (!draft.scheduleTimeZone.trim())
        return problem("schedule", "Enter a time zone.");
    } else {
      if (!isWhole(draft.intervalMinutes, 10080))
        return problem("schedule", "Enter an interval of 1 to 10,080 minutes.");
      if (!draft.scheduleStart || !draft.scheduleEnd)
        return problem("schedule", "Enter a start time and an end time.");
      if (!draft.scheduleDays.length)
        return problem("schedule", "Choose at least one day.");
    }
    if (!isWhole(draft.maxRunsPerMonth, 1000))
      return problem("schedule", "Enter 1 to 1,000 runs a month.");
    if (draft.maxScheduledRuns && !isWhole(draft.maxScheduledRuns, 1000))
      return problem("schedule", "Stop after 1 to 1,000 runs.");
  }
  if (draft.maxFindings.trim() && !isWhole(draft.maxFindings, 50))
    return problem("findings", "Enter a number from 1 to 50.");
  if (draft.rules.some((rule) => !rule.path.trim()))
    return problem("scope", "Enter a path for each rule.");
  return undefined;
}

function scheduleValue(draft: Draft) {
  if (!draft.scheduled) return "Off";
  if (draft.scheduleType === "cron")
    return describeCron(draft.cronExpression) ?? draft.cronExpression;
  return draft.intervalMinutes === "1"
    ? "Every minute"
    : `Every ${draft.intervalMinutes} minutes`;
}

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
  // A pricier default model starts with a cost limit that gives it room.
  const startingCents = Math.max(
    DEFAULT_TEST.maxCostCents,
    suggestedCostCents(defaultModel(state)),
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
    role: source && source.role !== DEFAULT_ROLE ? source.role : "",
    rules,
    strictBrowserScope: source?.strictBrowserScope ?? false,
    requireCleanup: source ? source.requireCleanup : false,
    mcpTools: source?.mcpTools.join("\n") ?? "",
    software: source?.software,
    maxFindings: String(source?.maxFindings ?? DEFAULT_TEST.maxFindings),
    maxMinutes: String(source?.maxMinutes ?? DEFAULT_TEST.maxMinutes),
    maxCostDollars: (
      (source
        ? (source.maxCostCents ?? DEFAULT_TEST.maxCostCents)
        : startingCents) / 100
    ).toFixed(2),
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
  openConnections,
  windowOpen,
  windows,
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
  openConnections: () => void;
  windowOpen: boolean;
  /** Windows that open over this one, so its fields stay as they are. */
  windows: ReactNode;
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
  const [defaults, setDefaults] = useState(() => draftFor(editor, state));
  const [credentialSaves, setCredentialSaves] = useState(0);
  const [draft, setDraft] = useState(defaults);
  const inline = useInline(InlineId) === "editor",
    dirty = JSON.stringify(defaults) !== JSON.stringify(draft);

  // The account default is only for new agents.
  const modelOf = (values: Draft) =>
    values.model || (editingExisting ? DEFAULT_MODEL : defaultModel(state));
  const selectedModel = modelOf(draft);
  const schedulePaymentOf = (values: Draft) =>
    values.schedulePaymentMethod ??
    (creditsOffered(state, {
      model: modelOf(values),
      execution: values.execution,
    })
      ? suggestedPayment(state, modelOf(values))
      : "customer_key");
  // Credits can't pay for every model, so a schedule may have to change to a key.
  const savedSchedulePayment = (values: Draft) =>
    !supportsCredits(modelOf(values), values.execution)
      ? values.schedulePaymentMethod && "customer_key"
      : values.scheduled
        ? schedulePaymentOf(values)
        : undefined;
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
  const [openSetting, setOpenSetting] = useState("");
  const [settingError, setSettingError] = useState({
    setting: "",
    message: "",
  });
  // Low settings are fine, but only when someone means them.
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [projectOptionsOpen, setProjectOptionsOpen] = useState(
    editor.type === "project" && Boolean(editor.id),
  );
  const [contract, setContract] = useState<ContractImport>(emptyContractImport);
  const projectItems = useMemo(
    () =>
      Object.fromEntries(
        state.projects.map((project) => [
          project.id,
          !project.name
            ? project.origin
            : // The address is only needed to tell two projects apart.
              state.projects.some(
                  (other) =>
                    other.id !== project.id && other.name === project.name,
                )
              ? `${project.name} · ${project.origin}`
              : project.name,
        ]),
      ),
    [state.projects],
  );
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  useEffect(() => keepPage(), []);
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
  const addContractGoals = (additions: ContractExpectation[]) => {
    const keys = new Set(additions.map(goalKey));
    const retained = draft.expectations.filter(
      (item) => !keys.has(goalKey(item)),
    );
    if (retained.length + additions.length > 100)
      return "An agent can have at most 100 contract goals.";
    if (JSON.stringify([...retained, ...additions]).length > 60_000)
      return "Contract goals must fit within 60 KB. Select fewer goals.";
    setDraft((current) => ({
      ...current,
      expectations: [...retained, ...additions],
      // The hosted sandbox can't enforce path rules, and without any the goals
      // are already in scope.
      rules: hostedSandbox
        ? current.rules
        : [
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
    return undefined;
  };

  const forAgent = editor.type === "agent" || editor.type === "setup";
  const newAgent =
    editor.type === "setup" || (editor.type === "agent" && !editor.id);
  const forApp = editor.type === "agent" && !repository && !!draft.projectId;
  const hasFiles = Boolean(state.hosted) && forApp;
  const tokens = useApiTokens({
    projectId: forApp ? draft.projectId : "",
    selected: draft.apiCredentials,
    savedCredentials: state.savedCredentials?.[draft.projectId],
    request,
  });
  const projectFiles = useProjectFiles({
    projectId: draft.projectId,
    enabled: hasFiles,
    selected: draft.inputFiles,
    select: (change) =>
      setDraft((current) => ({
        ...current,
        inputFiles: change(current.inputFiles),
      })),
    request,
  });
  const canConnect =
    Boolean(state.hosted) &&
    (!state.permissions || state.permissions.includes("credentials"));
  const alerts = useAlertPlaces({
    // Read again when the Connections window closes.
    enabled: forAgent && canConnect && !windowOpen,
    projectId: draft.projectId,
    request,
  });

  const runSettings = {
    model: selectedModel,
    // A field that is still being filled in is not a low limit.
    maxMinutes: isWhole(draft.maxMinutes, MAX_RUN_MINUTES)
      ? Number(draft.maxMinutes)
      : Number(defaults.maxMinutes),
    maxCostCents: isCost(draft.maxCostDollars)
      ? Math.round(Number(draft.maxCostDollars) * 100)
      : undefined,
  };
  const advice = forAgent ? settingsAdvice(runSettings, models) : undefined;
  // Billing keys belong to one provider.
  const withModel = (current: Draft, model: ModelId): Draft => ({
    ...current,
    model,
    providerKeyId:
      modelProvider(model) === modelProvider(selectedModel)
        ? current.providerKeyId
        : null,
  });
  const changeModel = (model: ModelId) =>
    setDraft((current) => {
      const cents = Math.round(Number(current.maxCostDollars) * 100);
      // A suggested cost follows the model. A cost someone typed stays.
      const suggested =
        cents === suggestedCostCents(selectedModel) ||
        (newAgent && current.maxCostDollars === defaults.maxCostDollars);
      return {
        ...withModel(current, model),
        ...(suggested
          ? { maxCostDollars: (suggestedCostCents(model) / 100).toFixed(2) }
          : {}),
      };
    });
  const recommended = (): Draft => {
    if (!advice) return draft;
    const { model, maxMinutes, maxCostCents } = advice.recommended;
    return {
      ...(model === selectedModel ? draft : withModel(draft, model)),
      maxMinutes: String(maxMinutes),
      ...(maxCostCents === undefined
        ? {}
        : { maxCostDollars: (maxCostCents / 100).toFixed(2) }),
    };
  };
  const setting = (id: string) => ({
    open: openSetting === id,
    setOpen: (open: boolean) => {
      // A window opened from a setting returns to it.
      if (!open && windowOpen) return;
      setOpenSetting((current) => (open ? id : current === id ? "" : current));
      if (!open)
        setSettingError((current) =>
          current.setting === id ? { setting: "", message: "" } : current,
        );
    },
    error: settingError.setting === id ? settingError.message : undefined,
  });
  const alertValue = alertSummary(draft.notificationEvents, alerts.places);
  const sites = lines(draft.additionalOrigins);

  // The values come in, so "Use recommended and start" saves what it just set.
  async function save(runNow: boolean, draft: Draft) {
    if (saving || projectFiles.busy) return;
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
            schedulePaymentMethod: savedSchedulePayment(draft),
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
        if (inline) {
          // The settings page has no window to close. Show what was saved.
          const next = {
            ...defaults,
            projectId: draft.projectId,
            credentialKind: draft.credentialKind,
          };
          setDefaults(next);
          setDraft(next);
          setCredentialSaves((value) => value + 1);
        } else close();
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
      const role = draft.role.trim() || DEFAULT_ROLE;
      const maxMinutes = Number(draft.maxMinutes.trim() || defaults.maxMinutes);
      const costText = draft.maxCostDollars.trim();
      if (!isCost(costText))
        throw new Error(
          "Enter a cost limit above $0 with at most two decimals.",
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
        additionalOrigins: lines(draft.additionalOrigins),
        rules: draft.rules.map(({ method, path, purpose, effect }) => ({
          methods: [method],
          path,
          purpose,
          effect,
        })),
        mcpTools: lines(draft.mcpTools),
        apiCredentials: draft.apiCredentials,
        inputFiles: draft.inputFiles,
        software: draft.software,
        mode: maxFindings === 1 ? "first" : "coverage",
        model: draft.model,
        providerKeyId: draft.providerKeyId,
        schedulePaymentMethod: savedSchedulePayment(draft),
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
        setScopeError("Add a path with Purpose set to Test.");
        setError("Check the custom scope rules.");
        setOpenSetting("scope");
      } else {
        if (/(?:^|; )(?:agent\.)?rules[.:]/.test(message)) {
          setScopeError(message);
          setOpenSetting("scope");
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
    const runNow =
      (event.nativeEvent as SubmitEvent).submitter?.id === "save-run-editor";
    if (forAgent) {
      setError("");
      if (editor.type === "agent" && !draft.projectId)
        return setError("Choose a project.");
      const problem = settingProblem(draft);
      setSettingError(problem ?? { setting: "", message: "" });
      if (problem) return setOpenSetting(problem.setting);
      if (runNow && advice) return setAsking(true);
    }
    void save(runNow, draft);
  };
  const stopAsking = () => {
    setAsking(false);
    requestAnimationFrame(() =>
      document.getElementById("save-run-editor")?.focus(),
    );
  };
  const startWith = (values: Draft) => {
    setAsking(false);
    setDraft(values);
    void save(true, values);
  };

  return (
    <SettingRoot
      open
      onOpenChange={(open) => {
        if (open || saving) return;
        // One step back at a time, so nothing that was typed is lost.
        if (openSetting) setOpenSetting("");
        else if (asking) stopAsking();
        else close();
      }}
      disablePointerDismissal={saving}
    >
      <DialogFrame
        id="editor"
        title={editorTitle(editor)}
        onClose={close}
        closeDisabled={saving}
        wide={forAgent}
        footer={
          asking ? (
            <>
              <p
                className="editor-ask"
                tabIndex={-1}
                ref={takeFocus}
                aria-describedby="low-settings"
              >
                Start with low settings?
              </p>
              <Button type="button" variant="secondary" onClick={stopAsking}>
                Back
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => startWith(draft)}
              >
                Start anyway
              </Button>
              <Button
                type="button"
                className="primary-action"
                onClick={() => startWith(recommended())}
              >
                Use recommended and start
              </Button>
            </>
          ) : inline && !dirty ? null : (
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
                  disabled={saving || projectFiles.busy || needsKey}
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
                  disabled={saving || projectFiles.busy || needsKey}
                >
                  {editor.rerun ? "Save and run now" : "Start testing"}
                </Button>
              ) : null}
            </>
          )
        }
      >
        <form id="editor-form" onSubmit={onSubmit} inert={asking}>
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
              key={credentialSaves}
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
              ) : null}
              <RunLimitsRow
                project={
                  editor.type === "setup" ? undefined : state.bounded ? (
                    <HistorySelect
                      arc
                      kind="project"
                      request={request}
                      label="Project"
                      value={draft.projectId}
                      onChange={changeProject}
                      initialItems={projectItems}
                    />
                  ) : (
                    <ProjectSelect
                      label="Project"
                      value={draft.projectId || null}
                      onValueChange={(value) => changeProject(value ?? "")}
                      items={projectItems}
                      placeholder="Select project"
                    />
                  )
                }
                model={selectedModel}
                allowed={models}
                changeModel={changeModel}
                minutes={draft.maxMinutes}
                defaultMinutes={defaults.maxMinutes}
                changeMinutes={(value) => update("maxMinutes", value)}
                cost={draft.maxCostDollars}
                changeCost={(value) => update("maxCostDollars", value)}
                settings={runSettings}
                advice={advice}
                useRecommended={() => {
                  setDraft(recommended());
                  // The button that was pressed goes away.
                  document.getElementById("f-model")?.focus();
                }}
                disabled={saving}
              />
              {needsKey ? (
                <ModelNeedsKey
                  state={state}
                  agent={{ model: selectedModel, execution: draft.execution }}
                  open={openProviderKeys}
                  choose={(next) => {
                    changeModel(next);
                    // The button that was pressed goes away.
                    document.getElementById("f-model")?.focus();
                  }}
                />
              ) : null}
              {runActive ? (
                <p className="hint">Changes apply to the next run.</p>
              ) : null}
              {asksTask ? (
                <TaskArea
                  id="f-task"
                  maxLength={MAX_AGENT_BRIEF_LENGTH}
                  autoFocus={editor.type !== "setup"}
                  label={marker(
                    repository ? "What to look for" : "What should Lux test?",
                    false,
                  )}
                  rows={4}
                  value={draft.task}
                  onValueChange={(value) => update("task", value)}
                  placeholder={defaultTask}
                />
              ) : null}
              <div className="editor-settings">
                {repository ? (
                  <EditorSetting
                    label="Branch"
                    value={draft.branch.trim() || "Default"}
                    changed={Boolean(draft.branch.trim())}
                    {...setting("branch")}
                  >
                    <TextField
                      id="f-branch"
                      label="Branch"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="Default branch"
                      value={draft.branch}
                      onValueChange={(value) => update("branch", value)}
                    />
                  </EditorSetting>
                ) : null}
                {hasFiles ? (
                  <EditorSetting
                    label="Files"
                    value={
                      projectFiles.busy
                        ? "Saving…"
                        : countOf(
                            draft.inputFiles.map(
                              (id) =>
                                projectFiles.files?.find(
                                  (file) => file.id === id,
                                )?.name ?? "1 file",
                            ),
                            "files",
                          )
                    }
                    changed={draft.inputFiles.length > 0}
                    {...setting("files")}
                  >
                    <ProjectFiles
                      project={projectFiles}
                      selected={draft.inputFiles}
                      change={(ids) => update("inputFiles", ids)}
                    />
                  </EditorSetting>
                ) : null}
                <EditorSetting
                  label="Schedule"
                  value={scheduleValue(draft)}
                  changed={draft.scheduled}
                  wide
                  {...setting("schedule")}
                >
                  <ScheduleSettings draft={draft} update={update}>
                    {draft.scheduled && !needsKey ? (
                      <SchedulePayment
                        state={state}
                        model={selectedModel}
                        execution={draft.execution}
                        method={schedulePaymentOf(draft)}
                        choose={(method) =>
                          update("schedulePaymentMethod", method)
                        }
                        maxCostDollars={draft.maxCostDollars}
                        selected={draft.providerKeyId}
                        open={openProviderKeys}
                      />
                    ) : null}
                  </ScheduleSettings>
                </EditorSetting>
                {state.hosted &&
                !repository &&
                (!draft.software || draft.software.clis?.length) ? (
                  <EditorSetting
                    label="Tools"
                    value={countOf(
                      (draft.software?.clis ?? []).map(cliLabel),
                      "tools",
                    )}
                    changed={Boolean(draft.software?.clis?.length)}
                    {...setting("tools")}
                  >
                    <CliSelection
                      value={draft.software}
                      change={(software) => update("software", software)}
                    />
                  </EditorSetting>
                ) : null}
                <EditorSetting
                  label="Alerts"
                  value={alertValue.value}
                  low={alertValue.low}
                  changed={
                    shownAlerts(draft.notificationEvents).join() !==
                    shownAlerts([...bugAlertEvents]).join()
                  }
                  {...setting("alerts")}
                >
                  <AgentAlerts
                    events={draft.notificationEvents}
                    change={(events) => update("notificationEvents", events)}
                    places={alerts.places}
                    hosted={Boolean(state.hosted)}
                    canConnect={canConnect}
                    connect={openConnections}
                  />
                </EditorSetting>
                {repository ? null : (
                  <>
                    <EditorSetting
                      label="API contract"
                      value={
                        contract.preview
                          ? "Not added yet"
                          : draft.expectations.length === 1
                            ? "1 goal"
                            : countOf(
                                draft.expectations.map(({ goal }) => goal),
                                "goals",
                              )
                      }
                      low={Boolean(contract.preview)}
                      changed={draft.expectations.length > 0}
                      wide
                      {...setting("contract")}
                    >
                      <ContractGoals
                        value={contract}
                        change={(patch) =>
                          setContract((current) => ({ ...current, ...patch }))
                        }
                        saved={draft.expectations}
                        add={addContractGoals}
                        remove={(index) =>
                          update(
                            "expectations",
                            draft.expectations.filter(
                              (_, position) => position !== index,
                            ),
                          )
                        }
                      />
                    </EditorSetting>
                    {editor.type === "setup" ? null : (
                      <EditorSetting
                        label="MCP tools"
                        value={countOf(lines(draft.mcpTools), "tools")}
                        changed={Boolean(draft.mcpTools.trim())}
                        {...setting("mcp")}
                      >
                        <TaskArea
                          label="MCP tools Lux can use"
                          rows={3}
                          spellCheck={false}
                          autoCapitalize="none"
                          placeholder="logs/search"
                          value={draft.mcpTools}
                          onValueChange={(value) => update("mcpTools", value)}
                        />
                        <p className="hint">
                          One connection and tool per line. Use connections
                          saved in the project.
                        </p>
                      </EditorSetting>
                    )}
                    {tokens.shown ? (
                      <EditorSetting
                        label="API tokens"
                        value={countOf(draft.apiCredentials, "tokens")}
                        changed={draft.apiCredentials.length > 0}
                        {...setting("tokens")}
                      >
                        <ApiTokenSelection
                          tokens={tokens}
                          selected={draft.apiCredentials}
                          change={(names) => update("apiCredentials", names)}
                        />
                      </EditorSetting>
                    ) : null}
                    <EditorSetting
                      label={showLimits ? "Test scope" : "Other sites"}
                      value={
                        draft.rules.length
                          ? draft.rules.length === 1
                            ? "1 rule"
                            : `${draft.rules.length} rules`
                          : countOf(sites, "sites")
                      }
                      changed={
                        sites.length > 0 ||
                        draft.rules.length > 0 ||
                        draft.strictBrowserScope ||
                        draft.requireCleanup
                      }
                      wide={showLimits}
                      {...setting("scope")}
                    >
                      <TaskArea
                        id="f-additionalOrigins"
                        label="Other sites Lux can use"
                        rows={3}
                        spellCheck={false}
                        autoCapitalize="none"
                        placeholder="https://login.example.com"
                        value={draft.additionalOrigins}
                        onValueChange={(value) =>
                          update("additionalOrigins", value)
                        }
                      />
                      <p className="hint">
                        One URL per line. These sites can receive the test
                        login.
                      </p>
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
                          <ScopeEditor
                            rules={draft.rules}
                            error={scopeError}
                            updateRule={updateRule}
                            add={() => {
                              setScopeError("");
                              update("rules", [...draft.rules, newRule()]);
                            }}
                            remove={(id) => {
                              setScopeError("");
                              update(
                                "rules",
                                draft.rules.filter((rule) => rule.id !== id),
                              );
                            }}
                          />
                        </>
                      ) : null}
                    </EditorSetting>
                  </>
                )}
                <EditorSetting
                  label="Maximum findings"
                  value={draft.maxFindings.trim() || defaults.maxFindings}
                  changed={
                    (draft.maxFindings.trim() || defaults.maxFindings) !==
                    String(DEFAULT_TEST.maxFindings)
                  }
                  {...setting("findings")}
                >
                  <TextField
                    id="f-maxFindings"
                    label="Maximum findings"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={50}
                    placeholder={defaults.maxFindings}
                    value={draft.maxFindings}
                    onValueChange={(value) => update("maxFindings", value)}
                  />
                </EditorSetting>
                {repository ? null : (
                  <EditorSetting
                    label="User role"
                    value={draft.role.trim() || "Automatic"}
                    changed={Boolean(draft.role.trim())}
                    {...setting("role")}
                  >
                    <TextField
                      id="f-role"
                      label="User role"
                      placeholder={DEFAULT_ROLE}
                      value={draft.role}
                      onValueChange={(value) => update("role", value)}
                    />
                  </EditorSetting>
                )}
                <EditorSetting
                  label="Agent name"
                  value={draft.agentName.trim() || "Automatic"}
                  changed={Boolean(draft.agentName.trim())}
                  {...setting("name")}
                >
                  <TextField
                    id={editor.type === "setup" ? "f-agentName" : "f-name"}
                    label="Agent name"
                    maxLength={200}
                    value={draft.agentName}
                    onValueChange={(value) => update("agentName", value)}
                    placeholder={
                      repository ??
                      suggestedAgentName(draft.task.trim() || defaultTask)
                    }
                  />
                </EditorSetting>
                {state.hosted ? (
                  <EditorSetting
                    label="Billing account"
                    value={
                      needsKey
                        ? "No key"
                        : draft.providerKeyId
                          ? (state.billingKeys?.find(
                              (key) =>
                                key.id === draft.providerKeyId &&
                                key.provider === modelProvider(selectedModel),
                            )?.name ?? draft.providerKeyId)
                          : "Default"
                    }
                    changed={Boolean(draft.providerKeyId)}
                    {...setting("billing")}
                  >
                    {needsKey ? null : (
                      <ProviderKeySelect
                        keys={state.billingKeys}
                        model={selectedModel}
                        value={draft.providerKeyId}
                        change={(value) => update("providerKeyId", value)}
                        request={request}
                        disabled={saving}
                      />
                    )}
                    <div id="editor-model-rates">
                      <p className="hint">
                        {MODELS[selectedModel].name} costs $
                        {rates.input / 1000000} input and $
                        {rates.output / 1000000} output per million tokens.
                      </p>
                      {rates.pricingNote ? (
                        <p className="hint">{rates.pricingNote}.</p>
                      ) : null}
                    </div>
                  </EditorSetting>
                ) : null}
                {executions.length > 1 || executionUnavailable ? (
                  <EditorSetting
                    label="Execution"
                    value={
                      executionUnavailable
                        ? "Unavailable"
                        : (state.connectors?.find(
                            (item) =>
                              selectedExecution === "local_worker" &&
                              item.id === draft.connectorId,
                          )?.name ?? EXECUTIONS[selectedExecution])
                    }
                    low={executionUnavailable}
                    changed={selectedExecution !== "openai_hosted"}
                    {...setting("execution")}
                  >
                    <label className="model-choice">
                      Execution
                      <NativeSelect
                        aria-label="Execution"
                        aria-describedby={
                          executionUnavailable
                            ? "execution-unavailable"
                            : undefined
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
                    {executionUnavailable ? (
                      <p id="execution-unavailable" className="hint">
                        {EXECUTIONS[selectedExecution]} is unavailable here.
                        Choose Hosted sandbox to save this agent.
                      </p>
                    ) : selectedExecution === "local_worker" &&
                      !draft.connectorId &&
                      state.localTargets ? (
                      <p className="hint">
                        Runs in Podman on the computer running this Lux
                        instance.
                      </p>
                    ) : null}
                    {selectedExecution === "local_worker" &&
                    state.connectors?.length ? (
                      <label className="model-choice">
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
                                !item.revokedAt ||
                                item.id === draft.connectorId,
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
                  </EditorSetting>
                ) : null}
                {editor.type === "setup" ? (
                  <EditorSetting
                    label="Project options"
                    value={
                      draft.projectName.trim() ||
                      (draft.projectNotes.trim() ||
                      draft.allowLocal ||
                      draft.keepTestData
                        ? "Changed"
                        : "Default")
                    }
                    changed={Boolean(
                      draft.projectName.trim() ||
                      draft.projectNotes.trim() ||
                      draft.allowLocal ||
                      draft.keepTestData,
                    )}
                    wide
                    {...setting("project")}
                  >
                    <ProjectFields
                      draft={draft}
                      update={update}
                      hosted={Boolean(state.hosted && !state.localTargets)}
                      setup
                    />
                  </EditorSetting>
                ) : null}
              </div>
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
      {windows}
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
  // A member with limited access can't read this with the workspace.
  const [readConfigured, setReadConfigured] = useState(false);
  const loginConfigured = bounded ? readConfigured : configured;
  const readLogin = useCallback(
    async (signal: AbortSignal) => {
      if (!bounded || !draft.projectId) return;
      setReadConfigured(false);
      const status = await request<{ configured: boolean }>(
        `/api/projects/${draft.projectId}/login-credentials`,
      );
      if (!signal.aborted) setReadConfigured(status.configured);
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
        <ProjectFields
          draft={draft}
          update={update}
          hosted={hosted}
          setup={setup}
          repository={repository}
        />
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

function ProjectFields({
  draft,
  update,
  hosted,
  setup,
  repository = false,
}: {
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  hosted: boolean;
  setup: boolean;
  repository?: boolean;
}) {
  return (
    <>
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
    </>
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
          variant="segmented"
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
