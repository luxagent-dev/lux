import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { Agent } from "../src/domain.ts";
import { DEFAULT_MODEL, type ModelId } from "../src/models.ts";
import {
  freeName,
  projectRepository,
  repositoryUrl,
  sameProjectOrigin,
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
import type { InvestigationDraft } from "./investigation-draft.ts";
import type { RequestFn, State } from "./model.ts";
import {
  RepositoryPicker,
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
} from "./schedule-form.ts";
import { ScheduleKey, type OpenProviderKeys } from "./schedule-key.tsx";
import { DialogFrame, FilterTabs, NativeSelect } from "./ui.tsx";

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

type SetupInput = {
  project: { origin: string };
  reuseProject: boolean;
  agent: Partial<Agent> & { maxMinutes: number; maxCostCents: number };
};
type Unanswered = { key: string; input: SetupInput; before: string[] };
// The last save that got no answer. It outlives the form, because someone may
// close the form and enter the same again.
let unanswered: Unanswered | undefined;

const sameTarget = (a: SetupInput, b: SetupInput) =>
  a.project.origin === b.project.origin;
const settings = ({ agent }: SetupInput) =>
  JSON.stringify([
    agent.branch,
    agent.maxMinutes,
    agent.maxCostCents,
    agent.cronExpression,
    agent.scheduleTimeZone,
  ]);
const sameSettings = (a: SetupInput, b: SetupInput) =>
  settings(a) === settings(b);

/** The agent that an unanswered save made, if it arrived. */
async function savedBy({ input, before }: Unanswered, request: RequestFn) {
  const now = await request<State>("/api/state");
  const project = now.projects.find((item) =>
    sameProjectOrigin(item.origin, input.project.origin),
  );
  return now.agents.find(
    (agent) =>
      !before.includes(agent.id) &&
      agent.projectId === project?.id &&
      (agent.branch ?? undefined) === input.agent.branch &&
      agent.maxMinutes === input.agent.maxMinutes &&
      agent.maxCostCents === input.agent.maxCostCents &&
      (agent.cronExpression ?? undefined) === input.agent.cronExpression,
  );
}

// The form scrolls, so its message can be below the part that is visible.
const showError = (element: HTMLElement | null) =>
  element?.scrollIntoView({ block: "nearest" });

/** The one form for a new investigation: which code to read, for how long, and when. */
export function InvestigationDialog({
  initial,
  state,
  request,
  refresh,
  start,
  close,
  draft,
  keepDraft,
  testApp,
  openProviderKeys,
  providerKeyDialog,
}: {
  initial?: RepositoryChoice;
  state: State;
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
  close: () => void;
  /** The fields from before the person had to sign in again. */
  draft?: InvestigationDraft;
  /** Told about every change, and about nothing once the form closes. */
  keepDraft: (draft: InvestigationDraft | undefined) => void;
  /** Opens the app test form, for a workspace that has a running app. */
  testApp?: () => void;
  openProviderKeys: OpenProviderKeys;
  providerKeyDialog: ReactNode;
}) {
  const [address, setAddress] = useState(
    draft?.address ?? (initial ? repositoryUrl(initial.repository) : ""),
  );
  const [chosen, setChosen] = useState<Branches>();
  const [checking, setChecking] = useState(
    Boolean(initial || draft?.repository),
  );
  const [branch, setBranch] = useState("");
  const [cost, setCost] = useState(
    draft?.cost ?? (DEFAULT_TEST.maxCostCents / 100).toFixed(2),
  );
  const [minutes, setMinutes] = useState(
    draft?.minutes ?? String(DEFAULT_TEST.maxMinutes),
  );
  const [when, setWhen] = useState<"now" | "schedule">(draft?.when ?? "now");
  const [schedule, setSchedule] = useState<SimpleSchedule>(
    draft?.schedule ?? {
      frequency: "weekly",
      days: WEEKDAYS,
      time: DEFAULT_TIME,
    },
  );
  const [zone, setZone] = useState(() => draft?.zone ?? browserTimeZone());
  const [app, setApp] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // What the link named when that is no branch of the repository.
  const [missing, setMissing] = useState("");
  const restored = useRef(draft);
  const repositoryName = useRef<HTMLDivElement>(null);

  const choose = useCallback(
    async (choice: RepositoryChoice) => {
      setChecking(true);
      setError("");
      setApp("");
      try {
        const found = await request<Branches>(
          `/api/repositories/branches?${new URLSearchParams({
            repository: choice.repository,
            ...(choice.branch ? { link: choice.branch } : {}),
          })}`,
        );
        const { linked } = found;
        setBranch(linked && linked !== found.defaultBranch ? linked : "");
        setMissing(choice.branch && !linked ? choice.branch : "");
        if (restored.current?.repository) {
          setBranch(restored.current.branch);
          setApp(restored.current.app);
        }
        restored.current = undefined;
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
    [request],
  );
  useEffect(() => {
    if (draft?.repository) void choose({ repository: draft.repository });
    else if (initial) void choose(initial);
  }, [draft, initial, choose]);
  useEffect(() => {
    keepDraft({
      address,
      repository: chosen?.repository ?? restored.current?.repository,
      branch: chosen ? branch : (restored.current?.branch ?? ""),
      app: chosen ? app : (restored.current?.app ?? ""),
      cost,
      minutes,
      when,
      schedule,
      zone,
    });
  }, [
    address,
    app,
    branch,
    chosen,
    cost,
    keepDraft,
    minutes,
    schedule,
    when,
    zone,
  ]);
  useEffect(() => () => keepDraft(undefined), [keepDraft]);
  // The form replaces the field or row that had the focus.
  useEffect(() => {
    if (chosen) repositoryName.current?.focus();
  }, [chosen]);

  const apps = chosen ? runningApps(state.projects, chosen.repository) : [];
  const scheduled = when === "schedule";
  const runsPerMonth = monthlyRunLimit(schedule);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!chosen || saving) return;
    if (!costPattern.test(cost.trim()) || Number(cost) <= 0)
      return setError("Enter a cost limit above $0 with at most two decimals.");
    setSaving(true);
    setError("");
    // GitHub ignores capitals, so a known repository keeps its saved name.
    const known = state.projects
      .flatMap((project) => projectRepository(project) ?? [])
      .find((name) => name.toLowerCase() === chosen.repository.toLowerCase());
    const input: SetupInput = {
      project: { origin: app || repositoryUrl(chosen.repository) },
      reuseProject: true,
      agent: {
        // Lux names the agent of a repository after it, and decides where to look.
        ...(app
          ? {
              name: freeName(
                `${known ?? chosen.repository} (${targetName(app)})`,
                state.agents.map((agent) => agent.name),
              ),
            }
          : {}),
        ...(branch.trim() && !app ? { branch: branch.trim() } : {}),
        maxFindings: DEFAULT_TEST.maxFindings,
        maxMinutes: Number(minutes),
        maxCostCents: Math.round(Number(cost) * 100),
        ...(scheduled
          ? {
              cronExpression: cronFor(schedule),
              scheduleTimeZone: zone,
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
    try {
      let sent: Unanswered = {
        key: crypto.randomUUID(),
        input,
        before: state.agents.map((agent) => agent.id),
      };
      const earlier = unanswered;
      if (earlier && sameTarget(earlier.input, input)) {
        const again = sameSettings(earlier.input, input);
        const saved = await savedBy(earlier, request);
        if (saved && !again) {
          // Said once. Saving again adds a second investigation on purpose.
          unanswered = undefined;
          void refresh().catch(() => {});
          return setError(
            `Lux saved this investigation when you tried before, without your later changes. ${saved.cronExpression ? "It runs on its schedule." : "No run has started."} Close this window to see it, or save again to add another.`,
          );
        }
        // The same key: Lux answers with what it saved, or saves it now.
        if (again) sent = earlier;
      }
      unanswered = sent;
      const { agent } = await request<{ agent: Agent }>(
        "/api/setup",
        "POST",
        sent.input,
        { "Idempotency-Key": sent.key },
      );
      unanswered = undefined;
      await refresh();
      close();
      window.location.hash = `agent/${agent.id}`;
      if (!scheduled) start(agent.id);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      // The browser's own words for a lost connection help nobody.
      if (!message || cause instanceof TypeError) {
        setError("Lux did not answer. Try again.");
        // It may have been saved. Then the page behind the form shows it.
        void refresh().catch(() => {});
      } else {
        unanswered = undefined;
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  }

  const model = (state.defaultModel as ModelId) || DEFAULT_MODEL;
  const working = saving || checking;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
      disablePointerDismissal={working}
    >
      <DialogFrame
        id="new-investigation"
        title="New investigation"
        onClose={close}
        closeDisabled={saving}
        wide
        footer={
          chosen ? (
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
                disabled={saving}
              >
                {saving
                  ? "Saving…"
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
        {chosen ? (
          <form
            id="investigation-form"
            className="investigation-form"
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
            <div className="schedule-frequency">
              <span>When</span>
              <FilterTabs
                label="When"
                variant="pills"
                value={when}
                onChange={setWhen}
                options={[
                  ["now", "Now"],
                  ["schedule", "On a schedule"],
                ]}
              />
            </div>
            {scheduled ? (
              <>
                <div className="schedule-frequency">
                  <span>How often</span>
                  <FilterTabs
                    label="How often"
                    variant="pills"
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
                <ScheduleKey
                  state={state}
                  model={model}
                  open={openProviderKeys}
                />
              </>
            ) : null}
            {error ? (
              <p ref={showError} className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        ) : (
          <RepositoryPicker
            projects={state.projects}
            request={request}
            canConnect={state.permissions?.includes("credentials") ?? true}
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
