import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button as Action } from "./arc/button.tsx";
import {
  investigationDraft,
  settings,
  type Pending,
  type Investigation,
} from "./investigation-draft.ts";
import { InvestigationRecovery } from "./investigation-recovery.tsx";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { Agent, PaymentMethod } from "../src/domain.ts";
import {
  DEFAULT_MODEL,
  modelProvider,
  privateRepositoryModel,
  PROVIDERS,
  type ModelId,
} from "../src/models.ts";
import {
  freeName,
  projectRepository,
  repositoryUrl,
  repositoryAgent,
  runningApps,
  targetName,
} from "../src/repository-address.ts";
import {
  COST_LIMIT_SHORT_FIELD,
  COST_LIMIT_NOTICE,
  TIME_LIMIT_FIELD,
} from "../src/run-cost-copy.ts";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import type { RequestFn, State } from "./model.ts";
import {
  RepositoryPicker,
  type PrivateRepository,
  type RepositoryChoice,
} from "./repository-picker.tsx";
import { SimpleScheduleFields } from "./schedule-fields.tsx";
import {
  browserTimeZone,
  cronFor,
  DEFAULT_TIME,
  EVERY_DAY,
  monthlyRunLimit,
  type SimpleSchedule,
} from "./schedule/schedule-form.ts";
import {
  creditsOffered,
  ModelNeedsKey,
  SchedulePayment,
  suggestedPayment,
  unpayable,
  type OpenProviderKeys,
} from "./schedule/schedule-key.tsx";
import { Disclosure, FilterTabs, NativeSelect, SettingsRow } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";

import { keepPage } from "./leave.ts";
import { useUnsavedChanges } from "./use-unsaved-changes.ts";
import { Repairs } from "./repairs.tsx";
type Branches = {
  repository: string;
  defaultBranch: string | null;
  branches: string[];
  more: boolean;
  /** The branch that the link opened, or null when it opened none. */
  linked?: string | null;
};

const WEEKDAYS = [1, 2, 3, 4, 5];
const costPattern = /^\d{1,4}(?:\.\d{1,2})?$/;

/** The one form for a new investigation: which code to read, for how long, and when. */
export function InvestigationDialog({
  create,
  connect,
  initial,
  state,
  request,
  refresh,
  start,
  close,
  testApp,
  openProviderKeys,
  providerKeyDialog,
  company,
}: {
  create?: { configure: (id: string) => void; revision: number };
  connect: () => void;
  initial?: RepositoryChoice;
  state: State;
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agent: Agent, review?: boolean) => void;
  close: () => void;
  /** Opens the app test form, for a workspace that has a running app. */
  testApp?: () => void;
  openProviderKeys: OpenProviderKeys;
  providerKeyDialog: ReactNode;
  /** Other people work in this workspace. */
  company: boolean;
}) {
  const [address, setAddress] = useState(
    initial ? repositoryUrl(initial.repository) : "",
  );
  const [chosen, setChosen] = useState<Branches>();
  // The private repository to add when the form is saved.
  const [adding, setAdding] = useState<PrivateRepository>();
  const [checking, setChecking] = useState(Boolean(initial));
  const [branch, setBranch] = useState("");
  const [cost, setCost] = useState(
    (DEFAULT_TEST.maxCostCents / 100).toFixed(2),
  );
  const [minutes, setMinutes] = useState(String(DEFAULT_TEST.maxMinutes));
  const [when, setWhen] = useState<"manual" | "now" | "schedule">(
    create ? "manual" : "now",
  );
  const [name, setName] = useState<string>();
  const [setupFixes, setSetupFixes] = useState(false);
  const creating = !!create;
  const canRun = state.permissions?.includes("run") ?? true;
  const [schedule, setSchedule] = useState<SimpleSchedule>({
    frequency: "weekly",
    days: WEEKDAYS,
    time: DEFAULT_TIME,
  });
  const [zone, setZone] = useState(browserTimeZone);
  const defaultModel = (state.defaultModel as ModelId) || DEFAULT_MODEL;
  const [pickedModel, setModel] = useState(defaultModel);
  const [pickedPayment, setPayment] = useState<PaymentMethod>();
  const [app, setApp] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // What the link named when that is no branch of the repository.
  const [missing, setMissing] = useState("");
  const [draft, setDraft] =
    useState<Awaited<ReturnType<typeof investigationDraft>>>();
  const [recovery, setRecovery] = useState<{
    pending: Pending;
    agent?: Agent;
  }>();
  // Lux keeps what a recovery shows, so leaving it loses nothing.
  const dirty =
    !!create && !recovery && (!!address || !!chosen || name !== undefined);
  useUnsavedChanges(dirty && !saving);
  useEffect(() => (dirty ? keepPage() : undefined), [dirty]);
  const [retry, setRetry] = useState<Pending>();
  const [unanswered, setUnanswered] = useState(false);
  const initialRead = useRef(false);
  const primary = useRef<HTMLButtonElement>(null);
  const key = useRef("");
  const secret = state.investigationDraftKey;
  useEffect(() => draft?.watch(), [draft]);
  const repositoryName = useRef<HTMLDivElement>(null);

  const choose = useCallback(
    async (choice: RepositoryChoice) => {
      setChecking(true);
      setError("");
      setApp("");
      setSetupFixes(false);
      try {
        const found = await request<Branches>(
          choice.add
            ? `/api/repositories/private/branches?installationId=${choice.add.installationId}&repositoryId=${choice.add.repositoryId}`
            : `/api/repositories/branches?${new URLSearchParams({
                repository: choice.repository,
                ...(choice.branch ? { link: choice.branch } : {}),
              })}`,
        );
        setAdding(choice.add);
        const { linked } = found;
        setBranch(linked && linked !== found.defaultBranch ? linked : "");
        setMissing(choice.branch && !linked ? choice.branch : "");
        const storage =
          secret &&
          !choice.add &&
          !state.projects.some(
            (p) =>
              p.privateRepository &&
              projectRepository(p)?.toLowerCase() ===
                found.repository.toLowerCase(),
          )
            ? await investigationDraft(secret, found.repository)
            : undefined;
        setDraft(storage);
        setRetry(undefined);
        const pending = await storage?.read();
        setUnanswered(!!pending);
        if (pending) {
          const old = settings(pending.edited ?? pending);
          if (!choice.branch) setBranch(old.branch);
          if (
            !choice.branch &&
            runningApps(state.projects, found.repository).some(
              (p) => p.origin === old.app,
            )
          )
            setApp(old.app);
          setCost(old.cost);
          setMinutes(old.minutes);
          setModel(old.model);
          setPayment(old.payment);
          setWhen(
            creating && (old.manual || !canRun)
              ? "manual"
              : old.schedule
                ? "schedule"
                : "now",
          );
          if (creating) setName(old.name);
          if (old.schedule) setSchedule(old.schedule);
          if (old.zone) setZone(old.zone);
        }
        setChosen(found);
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : `Lux could not read ${choice.repository}.`,
        );
      } finally {
        setChecking(false);
      }
    },
    [request, secret, state.projects, creating, canRun],
  );
  useEffect(() => {
    if (initial && !initialRead.current) {
      initialRead.current = true;
      void choose(initial);
    }
  }, [initial, choose]);
  // The form replaces the field or row that had the focus.
  useEffect(() => {
    if (recovery) primary.current?.focus();
    else if (chosen) repositoryName.current?.focus();
  }, [chosen, recovery]);

  // GitHub ignores capitals, so a known repository keeps its saved name.
  const known =
    chosen &&
    state.projects.find(
      (project) =>
        projectRepository(project)?.toLowerCase() ===
        chosen.repository.toLowerCase(),
    );
  const isPrivate = !!adding || !!known?.privateRepository;
  const model = isPrivate
    ? privateRepositoryModel(
        pickedModel,
        state.billingKeys,
        state.allowedModels,
      )
    : pickedModel;
  const needsKey = unpayable(state, { model });
  const payment = pickedPayment ?? suggestedPayment(state, model);
  // Its code never leaves for the test of an app.
  const apps =
    chosen && !isPrivate ? runningApps(state.projects, chosen.repository) : [];
  const scheduled = when === "schedule";
  const runsPerMonth = monthlyRunLimit(schedule);

  const target = app
    ? state.projects.find((item) => item.origin === app)
    : known;
  const repository =
    (known && projectRepository(known)) || chosen?.repository || "";
  const suggestion = app
    ? freeName(
        `${repository} (${targetName(app)})`,
        state.agents.map((item) => item.name),
      )
    : repositoryAgent(
        { name: repository, task: DEFAULT_TEST.task, branch },
        known || { origin: repositoryUrl(repository) },
        state.agents,
      ).name;
  // What to do once the agent exists. Another tab or a reload forgets it.
  const setUpFixes = useRef(false);
  function values(): Investigation {
    const custom = create ? name?.trim() : undefined;
    const input = {
      project: { origin: app || repositoryUrl(repository) },
      reuseProject: true,
      agent: {
        // Leave an untouched repository name to the server, which sees every agent.
        ...(custom || app ? { name: custom || suggestion } : {}),
        ...(branch.trim() && !app ? { branch: branch.trim() } : {}),
        ...(model !== defaultModel ? { model } : {}),
        maxFindings: DEFAULT_TEST.maxFindings,
        maxMinutes: Number(minutes),
        maxCostCents: Math.round(Number(cost) * 100),
        ...(scheduled
          ? {
              cronExpression: cronFor(schedule),
              scheduleTimeZone: zone,
              ...(creditsOffered(state, { model })
                ? { model, schedulePaymentMethod: payment }
                : {}),
              scheduleWindow: {
                days: [...EVERY_DAY],
                start: "00:00",
                end: "24:00",
                maxRunsPerMonth: runsPerMonth,
              },
            }
          : {}),
      },
    };
    return {
      input,
      repository: chosen!.repository,
      model,
      defaultBranch: chosen!.defaultBranch,
      ...(custom ? { name: custom } : {}),
      ...(when === "manual" ? { manual: true } : {}),
    };
  }

  function open(agent: Agent, recovered?: Pending) {
    if (!create) close();
    window.location.hash = `agent/${agent.id}`;
    const manual = recovered ? recovered.manual : when === "manual";
    // Opening a recovered investigation can show the start step, but must
    // never start a paid run automatically, even if the account is ready.
    if (!agent.cronExpression && !manual) start(agent, !!recovered);
    else if (setUpFixes.current) create?.configure(agent.projectId);
  }

  async function check(pending: Pending) {
    try {
      const { agent } = await request<{ agent: Agent | null }>(
        "/api/setup",
        "POST",
        { check: pending.input },
        { "Idempotency-Key": pending.key, "X-Lux-Draft": draft!.scope },
      );
      setUnanswered(false);
      if (agent === null) {
        setRetry(pending);
        setRecovery(undefined);
        return pending;
      } else if (agent?.id) {
        await draft!.clear(pending);
        setRetry(undefined);
        setRecovery({ pending, agent });
        void refresh();
      } else setRecovery({ pending });
    } catch (cause) {
      const status = (cause as { status?: number })?.status;
      if (status === 403) {
        setRecovery(undefined);
        setError((cause as Error).message);
        void refresh();
      } else setRecovery({ pending });
    }
  }

  async function tryAgain(pending: Pending) {
    setSaving(true);
    try {
      await check(pending);
    } finally {
      setSaving(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!chosen || saving || (create && when !== "manual" && !canRun)) return;
    if (create && name !== undefined && !name.trim())
      return setError("Enter an agent name.");
    if (!costPattern.test(cost.trim()) || Number(cost) <= 0)
      return setError("Enter a cost limit above $0 with at most two decimals.");
    setSaving(true);
    setError("");
    const current = values();
    setUpFixes.current =
      !!create &&
      setupFixes &&
      !target &&
      !isPrivate &&
      (state.permissions?.includes("admin") ?? true);
    let sent: Pending | undefined;
    let original = retry;
    try {
      if (adding) {
        await request("/api/repositories/private", "POST", adding);
        setAdding(undefined);
        await refresh();
      }
      if (draft) {
        let claim = await draft.claim(current, original);
        while (claim.check) {
          original = await check(claim.pending);
          if (!original || needsKey) return;
          // Only an explicit form submission may continue after a miss.
          // Another tab could have claimed a different save during the check.
          claim = await draft.claim(current, original);
        }
        sent = claim.pending;
      }
      if (!sent) key.current ||= crypto.randomUUID();
      const { agent } = await request<{ agent: Agent }>(
        "/api/setup",
        "POST",
        current.input,
        {
          "Idempotency-Key": sent?.key ?? key.current,
          ...(draft ? { "X-Lux-Draft": draft.scope } : {}),
        },
      );
      if (!agent?.id) throw new TypeError();
      if (sent) await draft!.clear(sent);
      sent = undefined;
      await refresh();
      open(agent);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      if (sent) {
        const status = (cause as { status?: number })?.status;
        if (
          !status ||
          status < 400 ||
          status >= 500 ||
          status === 408 ||
          status === 401
        ) {
          setRecovery({ pending: sent });
          return;
        }
        if (
          original &&
          status === 409 &&
          /Idempotency-Key was already used/.test(message)
        ) {
          await check(original);
          return;
        }
        await draft!.clear(sent);
        setRetry(undefined);
        setUnanswered(false);
      }
      // The browser's own words for a lost connection help nobody.
      if (!message || cause instanceof TypeError)
        setError("Lux did not answer. Try again.");
      else if (/Idempotency-Key was already used/.test(message)) {
        setError(
          create
            ? "Lux already saved this investigation when you tried before. Return to Agents to see it."
            : "Lux already saved this investigation when you tried before. Close this window to see it.",
        );
        void refresh();
      } else setError(message);
    } finally {
      setSaving(false);
    }
  }

  const limits = (
    <div className="field-row align-start">
      <Input
        id="investigation-cost"
        label={COST_LIMIT_SHORT_FIELD}
        type="number"
        min={0.01}
        max={1000}
        step={0.01}
        required
        value={cost}
        onValueChange={setCost}
        description={COST_LIMIT_NOTICE}
      />
      <Input
        id="investigation-minutes"
        label={TIME_LIMIT_FIELD}
        type="number"
        min={1}
        max={MAX_RUN_MINUTES}
        required
        value={minutes}
        onValueChange={setMinutes}
      />
    </div>
  );
  const working = saving || checking;
  return (
    <Dialog.Root
      open={!create}
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
      disablePointerDismissal={working}
    >
      <DialogFrame
        id="new-investigation"
        title={recovery?.agent ? "Investigation saved" : "New investigation"}
        onClose={close}
        closeDisabled={saving}
        wide
        footer={
          recovery ? (
            recovery.agent ? (
              <>
                <Action
                  variant="ghost"
                  onClick={() => {
                    if (name?.trim() === recovery.agent!.name)
                      setName(undefined);
                    setRecovery(undefined);
                  }}
                >
                  Create another
                </Action>
                <Action
                  variant="primary"
                  ref={primary}
                  onClick={() => open(recovery.agent!, recovery.pending)}
                >
                  Open investigation
                </Action>
              </>
            ) : (
              <Action
                ref={primary}
                variant="primary"
                loading={saving}
                onClick={() => void tryAgain(recovery.pending)}
              >
                {saving ? "Checking…" : "Try again"}
              </Action>
            )
          ) : chosen ? (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={saving}
                onClick={close}
              >
                Cancel
              </Button>
              <Button
                id="save-investigation"
                className="primary-action"
                form="investigation-form"
                type="submit"
                disabled={saving || (needsKey && !unanswered)}
              >
                {saving
                  ? "Saving…"
                  : when === "manual"
                    ? "Create agent"
                    : scheduled
                      ? "Schedule investigation"
                      : "Start investigation"}
              </Button>
            </>
          ) : (
            <>
              {testApp ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="investigation-app"
                  disabled={checking}
                  onClick={testApp}
                >
                  Test an app
                </Button>
              ) : null}
              <Button
                type="submit"
                form="repository-form"
                className="primary-action"
                disabled={checking}
              >
                {checking ? "Reading repository…" : "Continue"}
              </Button>
            </>
          )
        }
      >
        {recovery ? (
          <InvestigationRecovery
            original={recovery.pending}
            current={values()}
            saved={!!recovery.agent}
            inline={!!create}
          />
        ) : chosen ? (
          <form
            id="investigation-form"
            className="investigation-form"
            onInvalid={(event) => {
              const trigger =
                event.currentTarget.querySelector<HTMLButtonElement>(
                  '.agent-limits button[aria-expanded="false"]',
                );
              if (
                trigger &&
                (event.target as HTMLElement).closest(".agent-limits")
              )
                trigger.click();
            }}
            onSubmit={save}
          >
            <div className="investigation-repository">
              <div ref={repositoryName} tabIndex={-1}>
                <span>Repository</span>
                <strong>{chosen.repository}</strong>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setChosen(undefined);
                  setMissing("");
                  setError("");
                }}
              >
                Change
              </Button>
            </div>
            {create ? (
              <Input
                label="Agent name"
                maxLength={200}
                required
                value={name ?? suggestion}
                onValueChange={setName}
              />
            ) : null}
            {app ? null : chosen.more || !chosen.branches.length ? (
              <Input
                id="investigation-branch"
                label="Branch"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={chosen.defaultBranch ?? "Default branch"}
                aria-describedby={missing ? "missing-branch" : undefined}
                value={branch}
                onValueChange={(value) => {
                  setBranch(value);
                  setMissing("");
                }}
              />
            ) : (
              <label className="model-choice">
                Branch
                <NativeSelect
                  id="investigation-branch"
                  aria-describedby={missing ? "missing-branch" : undefined}
                  value={branch}
                  onChange={(event) => {
                    setBranch(event.target.value);
                    setMissing("");
                  }}
                >
                  <option value="">
                    {chosen.defaultBranch
                      ? `${chosen.defaultBranch} (default)`
                      : "Default branch"}
                  </option>
                  {chosen.branches
                    .filter((name) => name !== chosen.defaultBranch)
                    .map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                </NativeSelect>
              </label>
            )}
            {missing && !app ? (
              <p id="missing-branch" className="form-error" role="alert">
                {`${chosen.repository} has no branch named ${missing}. Lux will read ${chosen.defaultBranch ?? "the default branch"} unless you choose another.`}
              </p>
            ) : null}
            {apps.length ? (
              <Checkbox.Group
                legend="Running app"
                value={app ? [app] : []}
                onValueChange={(values) =>
                  setApp(values.find((value) => value !== app) ?? "")
                }
              >
                {apps.map((project) => (
                  <Checkbox.Item
                    key={project.id}
                    value={project.origin}
                    label={`Check bugs in ${targetName(project.origin)}`}
                  />
                ))}
              </Checkbox.Group>
            ) : null}
            {!create ? limits : null}
            {create ? (
              <label className="model-choice">
                Run on
                <NativeSelect
                  aria-label="Run on"
                  value={when}
                  onChange={(e) => setWhen(e.target.value as typeof when)}
                >
                  <option value="manual">Manual</option>
                  {canRun ? (
                    <>
                      <option value="now">Now</option>
                      <option value="schedule">Schedule</option>
                    </>
                  ) : null}
                </NativeSelect>
              </label>
            ) : (
              <div className="schedule-frequency">
                <span>When</span>
                <FilterTabs
                  label="When"
                  variant="segmented"
                  value={when}
                  onChange={setWhen}
                  options={[
                    ["now", "Now"],
                    ["schedule", "On a schedule"],
                  ]}
                />
              </div>
            )}
            {scheduled ? (
              <>
                <div className="schedule-frequency">
                  <span>How often</span>
                  <FilterTabs
                    label="How often"
                    variant="segmented"
                    value={schedule.frequency}
                    onChange={(frequency) =>
                      setSchedule((current) => ({
                        frequency,
                        time: current.time,
                        days: frequency === "weekly" ? WEEKDAYS : EVERY_DAY,
                      }))
                    }
                    options={[
                      ["hourly", "Hourly"],
                      ["daily", "Daily"],
                      ["weekly", "Weekly"],
                    ]}
                  />
                </div>
                <SimpleScheduleFields
                  draft={{
                    cronExpression: cronFor(schedule),
                    scheduleTimeZone: zone,
                    maxMinutes: minutes,
                    maxCostDollars: cost,
                    maxRunsPerMonth: String(runsPerMonth),
                  }}
                  schedule={schedule}
                  choose={setSchedule}
                  setTimeZone={setZone}
                />
                {needsKey ? null : (
                  <SchedulePayment
                    state={state}
                    model={model}
                    open={openProviderKeys}
                    method={payment}
                    choose={setPayment}
                    maxCostDollars={cost}
                  />
                )}
              </>
            ) : null}
            {create ? (
              <>
                {isPrivate ? null : target ? (
                  <Repairs
                    key={target.id}
                    projectId={target.id}
                    request={request}
                    revision={create.revision}
                    readOnly={!(state.permissions?.includes("write") ?? true)}
                    configure={() => create.configure(target.id)}
                  />
                ) : when !== "now" &&
                  (state.permissions?.includes("admin") ?? true) ? (
                  <Checkbox.Group
                    legend="Automatic fixes"
                    value={setupFixes ? ["configure"] : []}
                    onValueChange={(values) =>
                      setSetupFixes(values.includes("configure"))
                    }
                  >
                    <Checkbox.Item
                      value="configure"
                      label="Open project settings after creation to set up draft pull requests"
                    />
                  </Checkbox.Group>
                ) : (
                  <SettingsRow label="Automatic fixes" value="Off" />
                )}
                <Disclosure
                  label="Limits and permissions"
                  className="agent-limits"
                >
                  {limits}
                  <p className="hint">
                    {app
                      ? "Lux can sign in and test the selected running app."
                      : "Investigations only read the repository."}
                  </p>
                </Disclosure>
              </>
            ) : null}
            {needsKey ? (
              <ModelNeedsKey
                state={state}
                agent={{ model }}
                open={openProviderKeys}
                choose={(next) => {
                  setModel(next);
                  setPayment(undefined);
                }}
              />
            ) : null}
            {isPrivate ? (
              <p className="hint">
                {`Lux sends this code to ${PROVIDERS[modelProvider(model)]}.${company ? " Everyone in this workspace can see the lines that Lux quotes." : ""}`}
              </p>
            ) : null}
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        ) : (
          <RepositoryPicker
            projects={state.projects}
            request={request}
            connect={
              (state.permissions?.includes("credentials") ?? true)
                ? connect
                : undefined
            }
            busy={checking}
            error={error}
            address={address}
            setAddress={(value) => {
              setAddress(value);
              setError("");
            }}
            choose={(choice) => void choose(choice)}
          />
        )}
      </DialogFrame>
      {providerKeyDialog}
    </Dialog.Root>
  );
}
