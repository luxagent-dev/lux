import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
  IconPlusOutline18 as PlusIcon,
  IconTrashOutline18 as TrashIcon,
} from "nucleo-ui-essential-outline-18";
import { HTTP_METHODS, isDefaultScope } from "../src/scope.ts";
import type { Agent, ProjectInput } from "../src/domain.ts";
import type { SoftwarePlan } from "../src/software-plan.ts";
import {
  suggestedAgentName,
  weekDays,
  type RequestFn,
  type State,
  type WebhookStatus,
} from "./model.ts";
import { DialogFrame } from "./ui.tsx";

export type EditorKind = "setup" | "agent" | "project" | "credential";
export interface EditorState {
  type: EditorKind;
  id?: string;
  copy?: boolean;
  rerun?: Agent;
}

type ScopeRow = {
  id: string;
  method: string;
  path: string;
  purpose: "test" | "support";
  effect: "resource" | "session";
};

type Draft = {
  projectId: string;
  projectOrigin: string;
  projectName: string;
  projectNotes: string;
  credentialEnv: string;
  allowLocal: boolean;
  mcps: string;
  agentName: string;
  task: string;
  role: string;
  rules: ScopeRow[];
  strictBrowserScope: boolean;
  requireCleanup: boolean;
  mcpTools: string;
  software?: SoftwarePlan;
  mode: "first" | "coverage";
  maxFindings: string;
  maxMinutes: string;
  maxActions: string;
  maxCostDollars: string;
  scheduled: boolean;
  intervalMinutes: string;
  scheduleDays: number[];
  scheduleStart: string;
  scheduleEnd: string;
  maxRunsPerMonth: string;
  credentialValue: string;
  credentialKind: string;
  loginUsername: string;
};

const methods = HTTP_METHODS;
const methodItems = Object.fromEntries(methods.map((value) => [value, value]));
const purposeItems = { test: "Test", support: "Support" };
const effectItems = { resource: "Resource", session: "Session" };
const modeItems = {
  first: "First confirmed bug",
  coverage: "Complete scoped coverage",
};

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
    projectId: source?.projectId ?? state.projects[0]?.id ?? "",
    projectOrigin: "",
    projectName: "",
    projectNotes: "",
    credentialEnv: "",
    allowLocal: false,
    mcps: "",
    agentName: editor.copy
      ? `${source?.name.slice(0, 193) ?? "Agent"} (copy)`
      : (source?.name ?? ""),
    task: source?.task ?? "",
    role: source?.role ?? "Customer",
    rules,
    strictBrowserScope: source?.strictBrowserScope ?? false,
    requireCleanup: source ? source.requireCleanup !== false : false,
    mcpTools: source?.mcpTools.join("\n") ?? "",
    software: source?.software,
    mode: source?.mode ?? "first",
    maxFindings: String(
      source?.maxFindings ?? (editor.type === "setup" ? 3 : 5),
    ),
    maxMinutes: String(
      source?.maxMinutes ?? (editor.type === "setup" ? 10 : 20),
    ),
    maxActions: String(
      source?.maxActions ?? (editor.type === "setup" ? 40 : 100),
    ),
    maxCostDollars: source?.maxCostCents
      ? (source.maxCostCents / 100).toFixed(2)
      : "",
    scheduled: !editor.copy && Boolean(source?.intervalMinutes),
    intervalMinutes: String(source?.intervalMinutes || 60),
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
  };
}

const titleFor = (editor: EditorState) =>
  editor.type === "setup"
    ? "Create agent"
    : editor.type === "project"
      ? "Add project"
      : editor.type === "credential"
        ? "Save target credential"
        : editor.rerun
          ? "Edit and rerun"
          : editor.copy
            ? "Copy agent"
            : editor.id
              ? "Edit agent"
              : "Create agent";

const actionFor = (editor: EditorState) =>
  editor.type === "setup"
    ? "Create agent"
    : editor.type === "project"
      ? "Add project"
      : editor.type === "credential"
        ? "Save credential"
        : editor.copy
          ? "Create copy"
          : editor.id
            ? "Save assignment"
            : "Create agent";

export function EditorDialog({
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
  state: State;
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
  notify: (message: string) => void;
  confirmChoice: (
    title: string,
    description: string,
    action?: string,
  ) => Promise<boolean>;
  onCreated: (agentId: string) => void;
}) {
  const [defaults] = useState(() => draftFor(editor, state));
  const [draft, setDraft] = useState(defaults);
  const [error, setError] = useState("");
  const [scopeError, setScopeError] = useState("");
  const [scopeOpen, setScopeOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [projectOptionsOpen, setProjectOptionsOpen] = useState(false);
  const [agentOptionsOpen, setAgentOptionsOpen] = useState(false);
  const [alertStatuses, setAlertStatuses] = useState<WebhookStatus[]>();
  const [alertError, setAlertError] = useState("");
  useEffect(() => {
    if (editor.type !== "agent" && editor.type !== "setup") return;
    let active = true;
    void request<WebhookStatus[]>("/api/account/webhooks")
      .then((statuses) => {
        if (active) setAlertStatuses(statuses);
      })
      .catch(() => {
        if (active) setAlertError("Could not load alert channels.");
      });
    return () => {
      active = false;
    };
  }, [editor.type, request]);
  const projectItems = useMemo(
    () =>
      Object.fromEntries(
        state.projects.map((project) => [
          project.id,
          `${project.name} · ${project.origin}`,
        ]),
      ),
    [state.projects],
  );
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const updateRule = (id: string, patch: Partial<ScopeRow>) => {
    setScopeError("");
    setDraft((current) => ({
      ...current,
      rules: current.rules.map((rule) =>
        rule.id === id ? { ...rule, ...patch } : rule,
      ),
    }));
  };

  async function save(runNow: boolean, connectKind?: "slack" | "discord") {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      if (editor.type === "credential") {
        await request(
          `/api/projects/${draft.projectId}/${draft.credentialKind === "login" ? "login-credentials" : "credentials"}`,
          "PUT",
          draft.credentialKind === "login"
            ? {
                username: draft.loginUsername,
                password: draft.credentialValue,
              }
            : { name: draft.credentialEnv, value: draft.credentialValue },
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
          credentialEnv: draft.credentialEnv,
          mcps: draft.mcps ? JSON.parse(draft.mcps) : [],
        };
        await request("/api/projects", "POST", project);
        await refresh();
        close();
        return;
      }
      const role = draft.role.trim() || defaults.role;
      const maxMinutes = Number(draft.maxMinutes.trim() || defaults.maxMinutes);
      const maxActions = Number(draft.maxActions.trim() || defaults.maxActions);
      const costText = draft.maxCostDollars.trim();
      if (costText && !/^\d{1,4}(?:\.\d{1,2})?$/.test(costText))
        throw new Error(
          "Enter a cost limit in dollars with at most two decimals.",
        );
      const maxCostCents = costText ? Math.round(Number(costText) * 100) : 0;
      const maxFindings = Number(
        draft.maxFindings.trim() || defaults.maxFindings,
      );
      const intervalMinutes = draft.scheduled
        ? Number(draft.intervalMinutes)
        : 0;
      const scheduleChanged =
        editor.type === "setup" ||
        !editor.id ||
        editor.copy ||
        Boolean(editor.rerun) ||
        draft.scheduled !== defaults.scheduled ||
        draft.intervalMinutes !== defaults.intervalMinutes ||
        draft.maxRunsPerMonth !== defaults.maxRunsPerMonth ||
        draft.maxMinutes !== defaults.maxMinutes ||
        draft.scheduleStart !== defaults.scheduleStart ||
        draft.scheduleEnd !== defaults.scheduleEnd ||
        draft.scheduleDays.join() !== defaults.scheduleDays.join();
      if (
        intervalMinutes > 0 &&
        scheduleChanged &&
        !(await confirmChoice(
          "Confirm schedule",
          `Schedule up to ${draft.maxRunsPerMonth} runs each month, at least ${intervalMinutes} minutes apart? Each run can reserve ${maxMinutes + 10} hosted minutes.`,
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
        name: draft.agentName.trim() || suggestedAgentName(draft.task),
        task: draft.task,
        role,
        strictBrowserScope: draft.strictBrowserScope,
        requireCleanup: draft.requireCleanup,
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
        software: draft.software,
        mode: draft.mode,
        maxFindings: draft.mode === "first" ? 1 : maxFindings,
        maxMinutes,
        maxActions,
        maxCostCents,
        intervalMinutes,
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
            credentialEnv: draft.credentialEnv,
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
      if (created || connectKind)
        window.location.hash = `agent/${savedAgent.id}`;
      if (connectKind) {
        window.location.assign(
          `/api/integrations/notifications/${connectKind}/start?${new URLSearchParams({ agentId: savedAgent.id })}`,
        );
        return;
      }
      if (runNow) start(savedAgent.id);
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
        requestAnimationFrame(() =>
          document.getElementById("add-rule")?.focus(),
        );
      } else {
        if (/(?:^|; )(?:agent\.)?rules[.:]/.test(message)) {
          setScopeError(message);
          setScopeOpen(true);
        }
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save(
      (event.nativeEvent as SubmitEvent).submitter?.id === "save-run-editor",
    );
  };
  const openInvalidSection = (event: FormEvent<HTMLFormElement>) => {
    const target = event.target as HTMLElement;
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
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal={saving}
    >
      <DialogFrame
        id="editor"
        title={titleFor(editor)}
        onClose={close}
        wide={editor.type === "agent" || editor.type === "setup"}
        footer={
          <>
            <Button type="button" variant="secondary" onClick={close}>
              Cancel
            </Button>
            {!editor.rerun ? (
              <Button
                id="save-editor"
                form="editor-form"
                type="submit"
                disabled={saving}
              >
                {actionFor(editor)}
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
                disabled={saving}
              >
                {editor.rerun ? "Save and run now" : "Create and run now"}
              </Button>
            ) : null}
          </>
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
              draft={draft}
              projectItems={projectItems}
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
                label={marker("Application URL", true)}
                type="url"
                required
                value={draft.projectOrigin}
                onValueChange={(value) => update("projectOrigin", value)}
                placeholder="https://staging.example.com"
              />
              <ProjectOptions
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
                    label={marker("Application URL", true)}
                    type="url"
                    required
                    value={draft.projectOrigin}
                    onValueChange={(value) => update("projectOrigin", value)}
                    placeholder="https://staging.example.com"
                  />
                </section>
              ) : (
                <Select
                  id="f-projectId"
                  label={marker("Project", true)}
                  aria-label="Project"
                  value={draft.projectId || null}
                  onValueChange={(value) =>
                    update("projectId", String(value ?? ""))
                  }
                  items={projectItems}
                  placeholder="Select project"
                  required
                />
              )}
              <section className="setup-section">
                <InputArea
                  id="f-task"
                  label={marker("Assignment", true)}
                  required
                  rows={3}
                  value={draft.task}
                  onValueChange={(value) => update("task", value)}
                  placeholder="Check that a user cannot sign in with the wrong password."
                />
                <Input
                  id={editor.type === "setup" ? "f-agentName" : "f-name"}
                  label={marker("Agent name", false)}
                  maxLength={200}
                  value={draft.agentName}
                  onValueChange={(value) => update("agentName", value)}
                  placeholder={suggestedAgentName(draft.task)}
                  description="Leave blank to use the task as the name."
                />
                <p className="hint">
                  {draft.rules.length
                    ? "Custom scope rules apply."
                    : "Lux can test any page or endpoint on this domain."}
                </p>
                <Collapsible.Root open={scopeOpen} onOpenChange={setScopeOpen}>
                  <Collapsible.DefaultTrigger>
                    Limit test scope <small>Optional</small>
                  </Collapsible.DefaultTrigger>
                  <Collapsible.DefaultPanel
                    className="options-panel"
                    keepMounted
                  >
                    <Checkbox
                      label="Apply these limits to images, scripts, and other page requests"
                      checked={draft.strictBrowserScope}
                      onCheckedChange={(value) =>
                        update("strictBrowserScope", value === true)
                      }
                    />
                    <Checkbox
                      label="Require a cleanup plan before changing app data"
                      checked={draft.requireCleanup}
                      onCheckedChange={(value) =>
                        update("requireCleanup", value === true)
                      }
                    />
                    <p className="hint">
                      Public images and scripts can load outside these limits by
                      default.
                    </p>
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
                  </Collapsible.DefaultPanel>
                </Collapsible.Root>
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
              <ScheduleSettings draft={draft} update={update} />
              {!editor.rerun ? (
                <section className="setup-section">
                  <h3>Bug alerts</h3>
                  <p>
                    Send new confirmed bugs from all your agents to a channel.
                    Lux saves this agent before it opens the channel picker.
                  </p>
                  {alertError ? (
                    <p className="form-error" role="alert">
                      {alertError}
                    </p>
                  ) : alertStatuses ? (
                    <div className="chat-actions">
                      {(["slack", "discord"] as const).map((kind) => (
                        <Button
                          key={kind}
                          type="button"
                          variant="secondary"
                          disabled={saving}
                          onClick={() => {
                            const form = document.getElementById(
                              "editor-form",
                            ) as HTMLFormElement | null;
                            if (form?.reportValidity()) void save(false, kind);
                          }}
                        >
                          {alertStatuses.some(
                            (status) =>
                              status.kind === kind && status.configured,
                          )
                            ? `Change ${kind === "slack" ? "Slack" : "Discord"} channel`
                            : `Connect ${kind === "slack" ? "Slack" : "Discord"}`}
                        </Button>
                      ))}
                    </div>
                  ) : (
                    <p>Loading alert channels…</p>
                  )}
                </section>
              ) : null}
              <AgentOptions
                defaults={defaults}
                draft={draft}
                update={update}
                includeMcp={editor.type !== "setup"}
                open={agentOptionsOpen}
                setOpen={setAgentOptionsOpen}
              />
            </>
          )}
          {error ? (
            <p id="form-error" className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}

function CredentialFields({
  draft,
  projectItems,
  update,
  configured,
  removeLogin,
}: {
  draft: Draft;
  projectItems: Record<string, string>;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  configured: boolean;
  removeLogin: () => Promise<void>;
}) {
  return (
    <>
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
      <Select
        label={marker("Credential type", true)}
        aria-label="Credential type"
        value={draft.credentialKind}
        onValueChange={(value) => {
          update("credentialKind", String(value));
          update("credentialValue", "");
        }}
        items={{ login: "Test login", api: "API token" }}
      />
      {draft.credentialKind === "login" ? (
        <>
          <p>
            {configured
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
          <p className="hint">
            Values are encrypted and are never shown after saving. In the
            assignment, use {"{{login:username}}"} and {"{{login:password}}"}.
            Login still needs a session scope rule. Stop project runs and wait
            for cleanup before replacing or removing this login.
          </p>
          {configured ? (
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
            label={marker("Configured credential variable", true)}
            required
            value={draft.credentialEnv}
            onValueChange={(value) => update("credentialEnv", value)}
            placeholder="LUX_TARGET_API_TOKEN"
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
            description="Use a credential variable configured on this project or its MCP connection. Values are encrypted and are never shown after saving."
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
  open,
  setOpen,
}: {
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  hosted: boolean;
  setup: boolean;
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
          placeholder="Defaults to the application URL"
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
        <Input
          label={marker("API credential variable", false)}
          value={draft.credentialEnv}
          onValueChange={(value) => update("credentialEnv", value)}
          placeholder="LUX_TARGET_API_TOKEN"
        />
        {!hosted ? (
          <Checkbox
            label="Allow this target on a local or private network (optional)"
            checked={draft.allowLocal}
            onCheckedChange={(value) => update("allowLocal", value)}
          />
        ) : null}
        {!setup ? (
          <InputArea
            label={marker("MCP connections", false)}
            rows={4}
            value={draft.mcps}
            onValueChange={(value) => update("mcps", value)}
            placeholder='[{"name":"logs","url":"https://example.com/mcp","tools":["search"],"readOnlyTools":["search"]}]'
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
                  items={purposeItems}
                />
                <Select
                  label="Write effect"
                  aria-label="Write effect"
                  value={rule.effect}
                  onValueChange={(value) =>
                    updateRule(rule.id, { effect: value as ScopeRow["effect"] })
                  }
                  items={effectItems}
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

function ScheduleSettings({
  draft,
  update,
}: {
  draft: Draft;
  update: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
}) {
  const frequency = !draft.scheduled
    ? "manual"
    : draft.intervalMinutes === "60"
      ? "hourly"
      : draft.intervalMinutes === "1440"
        ? "daily"
        : "custom";
  return (
    <section className="setup-section">
      <Select
        label="Run frequency"
        value={frequency}
        onValueChange={(value) => {
          if (value === "manual") update("scheduled", false);
          else {
            update("scheduled", true);
            if (value === "hourly") {
              update("intervalMinutes", "60");
              update("maxRunsPerMonth", "744");
            } else if (value === "daily") {
              update("intervalMinutes", "1440");
              update("maxRunsPerMonth", "31");
            } else if (value === "custom") {
              update("intervalMinutes", "120");
              update("maxRunsPerMonth", "30");
            }
            if (value === "hourly" || value === "daily") {
              update("scheduleDays", [0, 1, 2, 3, 4, 5, 6]);
              update("scheduleStart", "00:00");
              update("scheduleEnd", "00:00");
            }
          }
        }}
        items={{
          manual: "Manual",
          daily: "Daily",
          hourly: "Hourly",
          custom: "Custom interval",
        }}
      />
      {draft.scheduled ? (
        <fieldset id="schedule-fields" className="schedule-fields">
          <legend>Schedule limit</legend>
          {frequency === "custom" ? (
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
          <p className="hint">
            Up to {draft.maxRunsPerMonth || "0"} scheduled runs a month. Each
            run can reserve up to {Number(draft.maxMinutes || 0) + 10} hosted
            minutes, for up to{" "}
            {(
              Number(draft.maxRunsPerMonth || 0) *
              (Number(draft.maxMinutes || 0) + 10)
            ).toLocaleString()}{" "}
            hosted minutes at this limit. Failed and stopped runs count. Manual
            runs do not use this limit.
          </p>
          <details>
            <summary>Choose days and times</summary>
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
            <p className="hint">
              An end time of 00:00 means the end of the day.
            </p>
          </details>
        </fieldset>
      ) : (
        <p className="hint">
          Start a run when you choose. Lux will not start runs on a schedule.
        </p>
      )}
    </section>
  );
}

function AgentOptions({
  defaults,
  draft,
  update,
  includeMcp,
  open,
  setOpen,
}: {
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
      <Collapsible.DefaultPanel className="options-panel">
        <Input
          label={marker("User role", false)}
          placeholder={defaults.role}
          value={draft.role}
          onValueChange={(value) => update("role", value)}
        />
        <Select
          label={marker("Stop rule", false)}
          aria-label="Stop rule"
          value={draft.mode}
          onValueChange={(value) => update("mode", value as Draft["mode"])}
          items={modeItems}
        />
        <div className="field-row">
          {draft.mode === "coverage" ? (
            <Input
              label={marker("Maximum findings", false)}
              type="number"
              min={1}
              max={50}
              placeholder={defaults.maxFindings}
              value={draft.maxFindings}
              onValueChange={(value) => update("maxFindings", value)}
            />
          ) : null}
          <Input
            label={marker("Time limit (minutes)", false)}
            type="number"
            min={1}
            max={240}
            placeholder={defaults.maxMinutes}
            value={draft.maxMinutes}
            onValueChange={(value) => update("maxMinutes", value)}
          />
          <Input
            label={marker("Action limit", false)}
            type="number"
            min={5}
            max={1000}
            placeholder={defaults.maxActions}
            value={draft.maxActions}
            onValueChange={(value) => update("maxActions", value)}
          />
          <Input
            label={marker("Projected cost limit (USD)", false)}
            type="number"
            min={0.01}
            max={1000}
            step={0.01}
            placeholder="No cost limit"
            value={draft.maxCostDollars}
            onValueChange={(value) => update("maxCostDollars", value)}
          />
        </div>
        <p className="hint">
          Lux stops new model work when projected cost reaches this limit.
          Provider usage can arrive late, so this is not a guaranteed spending
          cap.
        </p>
        {includeMcp ? (
          <InputArea
            label={marker("MCP tool scope", false)}
            rows={2}
            value={draft.mcpTools}
            onValueChange={(value) => update("mcpTools", value)}
            placeholder="logs/search"
            description="One connection and tool per line. Select only tools configured for the project."
          />
        ) : null}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
