import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { Agent } from "../src/domain.ts";
import {
  DEFAULT_MODEL,
  modelProvider,
  PROVIDERS,
  type ModelId,
} from "../src/models.ts";
import {
  freeName,
  projectRepository,
  repositoryUrl,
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
} from "./schedule-form.ts";
import { ScheduleKey, type OpenProviderKeys } from "./schedule-key.tsx";
import { DialogFrame, FilterTabs, NativeSelect } from "./ui.tsx";

type Branches = {
  repository: string;
  defaultBranch: string | null;
  branches: string[];
  more: boolean;
};

const WEEKDAYS = [1, 2, 3, 4, 5];
const costPattern = /^\d{1,4}(?:\.\d{1,2})?$/;

/** The longest branch that a link inside the repository can mean. */
const linkedBranch = (branches: string[], link?: string) =>
  link
    ? branches
        .filter((name) => link === name || link.startsWith(`${name}/`))
        .toSorted((a, b) => b.length - a.length)[0]
    : undefined;

/** The one form for a new investigation: which code to read, for how long, and when. */
export function InvestigationDialog({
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
  initial?: RepositoryChoice;
  state: State;
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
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
  const [when, setWhen] = useState<"now" | "schedule">("now");
  const [schedule, setSchedule] = useState<SimpleSchedule>({
    frequency: "weekly",
    days: WEEKDAYS,
    time: DEFAULT_TIME,
  });
  const [zone, setZone] = useState(browserTimeZone);
  const [app, setApp] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const choose = useCallback(
    async (choice: RepositoryChoice) => {
      setChecking(true);
      setError("");
      setApp("");
      try {
        const found = await request<Branches>(
          choice.add
            ? `/api/repositories/private/branches?installationId=${choice.add.installationId}&repositoryId=${choice.add.repositoryId}`
            : `/api/repositories/branches?repository=${encodeURIComponent(choice.repository)}`,
        );
        setAdding(choice.add);
        const linked = linkedBranch(found.branches, choice.branch);
        setBranch(linked && linked !== found.defaultBranch ? linked : "");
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
    if (initial) void choose(initial);
  }, [initial, choose]);

  // GitHub ignores capitals, so a known repository keeps its saved name.
  const known =
    chosen &&
    state.projects.find(
      (project) =>
        projectRepository(project)?.toLowerCase() ===
        chosen.repository.toLowerCase(),
    );
  const isPrivate = !!adding || !!known?.privateRepository;
  // Its code never leaves for the test of an app.
  const apps =
    chosen && !isPrivate ? runningApps(state.projects, chosen.repository) : [];
  const scheduled = when === "schedule";
  const runsPerMonth = monthlyRunLimit(schedule);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!chosen || saving) return;
    if (!costPattern.test(cost.trim()) || Number(cost) <= 0)
      return setError("Enter a cost limit above $0 with at most two decimals.");
    setSaving(true);
    setError("");
    try {
      if (adding) {
        await request("/api/repositories/private", "POST", adding);
        setAdding(undefined);
        await refresh();
      }
      const { agent } = await request<{ agent: Agent }>("/api/setup", "POST", {
        project: { origin: app || repositoryUrl(chosen.repository) },
        reuseProject: true,
        agent: {
          // Lux names the agent of a repository after it, and decides where to look.
          ...(app
            ? {
                name: freeName(
                  `${(known && projectRepository(known)) ?? chosen.repository} (${targetName(app)})`,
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
      });
      await refresh();
      close();
      window.location.hash = `agent/${agent.id}`;
      if (!scheduled) start(agent.id);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Lux could not save this investigation.",
      );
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
              <div>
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
                value={branch}
                onValueChange={setBranch}
              />
            ) : (
              <label className="model-choice">
                Branch
                <NativeSelect
                  id="investigation-branch"
                  value={branch}
                  onChange={(event) => setBranch(event.target.value)}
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
