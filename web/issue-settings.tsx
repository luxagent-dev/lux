import { ConnectGithub } from "./github-connect.tsx";
import { useUnsavedChanges } from "./use-unsaved-changes";
import { Handoff } from "./direct-connection";
import { JiraConnection } from "./jira";
const ignoreSummary = () => {};
import RadioCards from "./uiarc/radio-cards/radio-cards";
import { openDetail, detailId, backToList } from "./settings-detail";
import Skeleton from "./uiarc/skeleton/skeleton";
import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { Select } from "./arc/select.tsx";
import { Disclosure, SettingsList, SettingsRow } from "./ui.tsx";
import { ItemContent, ItemDescription, ItemTitle } from "./shadcn/item.tsx";
import { PreviousIcon } from "./icons.tsx";
import { readFailure } from "./read-error.tsx";
import type { RequestFn } from "./model.ts";
import { Banner } from "@cloudflare/kumo/components/banner";
import type { issueSettings, projectIssues } from "../src/issue-tracking.ts";
import type {
  Destination,
  IssueSettings as Settings,
  Tracker,
} from "../src/issue-inputs.ts";
type Overview = Awaited<ReturnType<typeof issueSettings>>;
type Detail = Awaited<ReturnType<typeof projectIssues>>;
type Project = Overview["projects"][number];
export const trackers = {
  lux: "None",
  linear: "Linear",
  jira: "Jira",
  github: "GitHub Issues",
};
const destinations = {
  linear: "Linear team",
  jira: "Jira space",
  github: "GitHub repository",
};
export function trackerName(project: Project) {
  return project.tracker === "lux" && !project.revision
    ? "No default"
    : trackers[project.tracker];
}

function projectSummary(project: Project) {
  const name = trackerName(project);
  if (!project.active) return name + " · Connection changed";
  if (project.tracker === "lux") return name;
  if (project.tracker === "github") return name + " · Drafts only";
  return name + (project.mode === "manual" ? " · Manual" : " · Automatic");
}

const modes = {
  manual: "Manually",
  high: "High and critical",
  all: "All confirmed findings",
};

export function EditActions({
  save,
  discard,
  busy,
  disabled,
}: {
  save: () => void;
  discard: () => void;
  busy: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="issue-actions">
      <span className="hint" role="status">
        Unsaved changes
      </span>
      <Button variant="ghost" disabled={busy} onClick={discard}>
        Discard
      </Button>
      <Button
        variant="primary"
        loading={busy}
        disabled={disabled}
        onClick={save}
      >
        Save changes
      </Button>
    </div>
  );
}
export function IssueContents({
  issue,
  jira,
}: {
  issue: {
    title: string;
    body: string;
    sourceUrl: string;
    jira?: { issueTypeId: string; label: string };
  };
  jira: boolean;
}) {
  return (
    <div className="issue-contents">
      <strong>{issue.title}</strong>
      <div>{jira ? issue.body : issue.body.split("\n")[0]}</div>
      {issue.jira ? (
        <div>
          Jira type {issue.jira.issueTypeId} · Label {issue.jira.label}
        </div>
      ) : null}
      <a
        href={issue.sourceUrl}
        target="_blank"
        rel="noreferrer"
        title={issue.sourceUrl}
      >
        View finding in Lux
      </a>
    </div>
  );
}

export function IssueSettings({
  request,
  edit,
  connect,
  connecting,
}: {
  connecting: boolean;
  request: RequestFn;
  edit: boolean;
  connect: () => void;
}) {
  const [retry, setRetry] = useState(0),
    [data, setData] = useState<Overview>(),
    selected = data?.projects.find((p) => p.id === detailId()),
    [error, setError] = useState("");
  useEffect(() => {
    if (connecting) return;
    setError("");
    let live = true;
    void request<Overview>("/api/issue-tracking")
      .then((value) => {
        if (live) setData(value);
      })
      .catch((e) => {
        if (live) setError(readFailure(e).message);
      });
    return () => {
      live = false;
    };
  }, [request, connecting, retry]);
  if (data && selected)
    return (
      <ProjectForm
        request={request}
        edit={edit}
        project={selected}
        paused={data.automaticPaused}
        connect={connect}
        connecting={connecting}
        key={selected.id}
        back={() => backToList("issue-tracking")}
        saved={(project) => {
          setData({
            ...data,
            projects: data.projects.map((p) =>
              p.id === project.id ? project : p,
            ),
          });
        }}
      />
    );
  return (
    <>
      <h1 id="workspace-settings-title">Issue tracking</h1>
      {error ? (
        <div className="issue-connections">
          <p role="alert">{error}</p>
          <Button onClick={() => setRetry(retry + 1)}>Try again</Button>
        </div>
      ) : !data ? (
        <Skeleton label="Loading projects" lines={4} />
      ) : (
        <>
          {data.projects.length ? (
            <div className="issue-rows issue-projects">
              <SettingsList label="Projects">
                {data.projects.map((p) => (
                  <SettingsRow
                    key={p.id}
                    label={
                      <ItemContent>
                        <ItemTitle>{p.name}</ItemTitle>
                        <ItemDescription>{projectSummary(p)}</ItemDescription>
                      </ItemContent>
                    }
                    returnKey={p.id}
                    onClick={() => openDetail("issue-tracking", p.id)}
                  />
                ))}
              </SettingsList>
            </div>
          ) : (
            <p>Add a project to choose its issue tracker.</p>
          )}
          <div className="issue-connections issue-trackers">
            <span>
              {Object.values(data.connected).some(Boolean)
                ? "Connected to "
                : ""}
              {Object.entries(data.connected)
                .filter(([, name]) => name)
                .map(([key]) => trackers[key as Tracker])
                .join(", ") || "No trackers connected"}
            </span>
            {edit ? (
              <Button
                variant="ghost"
                aria-label="Manage connections"
                onClick={connect}
              >
                Manage
              </Button>
            ) : null}
          </div>
        </>
      )}
    </>
  );
}
const formValues = ({
  revision,
  tracker,
  destination,
  connection,
  mode,
}: Project): Settings => ({ revision, tracker, destination, connection, mode });
function ProjectForm({
  request,
  edit,
  project,
  paused,
  back,
  saved,
  connecting,
}: {
  connecting: boolean;
  request: RequestFn;
  edit: boolean;
  project: Project;
  paused: boolean;
  connect: () => void;
  back: () => void;
  saved: (p: Project) => void;
}) {
  const path = "/api/projects/" + project.id + "/issue-tracking";
  const [draft, setDraft] = useState(formValues(project)),
    [detail, setDetail] = useState<Detail>(),
    [options, setOptions] = useState<Destination[]>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [success, setSuccess] = useState(false);
  const [revision, refresh] = useState(0);
  const resume = () => refresh((x) => x + 1);
  const { tracker, mode } = draft;
  const [explicit, setExplicit] = useState(false);
  const dirty =
    explicit || JSON.stringify(formValues(project)) !== JSON.stringify(draft);
  // An older Linear default has a selected tracker even without a revision.
  const selectedTracker =
    !project.revision && project.tracker === "lux" && !dirty ? null : tracker;
  useUnsavedChanges(dirty);
  useEffect(() => {
    let live = true;
    void request<Detail>(path)
      .then((value) => {
        if (live) setDetail(value);
      })
      .catch((e) => {
        if (live) setError(readFailure(e).message);
      });
    return () => {
      live = false;
    };
  }, [path, request]);
  useEffect(() => {
    if (!edit || tracker === "lux" || connecting) return;
    let live = true;
    if (!revision) setOptions(undefined);
    setError("");
    void request<Destination[]>(
      "/api/issue-tracking/destinations?tracker=" + tracker,
    )
      .then((value) => {
        if (live) {
          setOptions(value);
          if (revision > 0 && value.length === 1 && !draft.destination) {
            const target = value[0]!;
            setDraft((d) => ({
              ...d,
              destination: target.destination,
              connection: target.connection,
            }));
          }
        }
      })
      .catch((e) => {
        if (live) setError(readFailure(e).message);
      });
    return () => {
      live = false;
    };
  }, [tracker, request, edit, connecting, revision, project.active]);
  const change = (value: Partial<Settings>) => {
    if (value.tracker) refresh(0);
    setDraft({ ...draft, ...value });
    setError("");
    setSuccess(false);
  };
  const selected = options?.find(
    (o) =>
      o.destination === draft.destination && o.connection === draft.connection,
  );
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const updated = await request<Project>(path, "PUT", draft);
      setExplicit(false);
      setDraft(formValues(updated));
      saved(updated);
      setSuccess(true);
    } catch (e) {
      setError(readFailure(e).message);
    } finally {
      setBusy(false);
    }
  };
  const count = detail && mode !== "manual" ? detail.volume[mode] : 0;
  const example = tracker !== "lux" ? detail?.examples?.[tracker] : undefined;
  return (
    <>
      <div className="issue-back">
        <Button
          variant="ghost"
          icon={<PreviousIcon />}
          disabled={busy}
          onClick={() => {
            if (!dirty) back();
            else setError("Save or discard your changes first.");
          }}
        >
          All projects
        </Button>
      </div>
      <h1 id="workspace-settings-title" className="issue-name">
        {project.name}
      </h1>
      <div className="issue-rows">
        <SettingsList>
          <div className="arc-choices">
            <h2 id="tracker">External issue tracker</h2>
            <p>
              Every finding stays in Lux. Choose where to also create issues.
            </p>
            {edit ? (
              <RadioCards
                layout="list"
                aria-labelledby="tracker"
                disabled={busy}
                value={selectedTracker}
                options={["linear", "jira", "github", "lux"].map((value) => ({
                  value,
                  label: trackers[value as Tracker],
                }))}
                onValueChange={(next) => {
                  if (!next || next === selectedTracker) return;
                  setExplicit(!project.revision && project.tracker === "lux");
                  change({
                    tracker: next as Tracker,
                    destination: "",
                    connection: "",
                    mode: "manual",
                  });
                }}
              />
            ) : (
              <span>{trackerName(project)}</span>
            )}
          </div>
          {tracker !== "lux" ? (
            <>
              {edit && options && !options.length ? (
                <div className="inline-setup">
                  {tracker === "github" ? (
                    <ConnectGithub
                      place="issues"
                      state="off"
                      canConnect
                      action={
                        <Handoff
                          label="Choose repositories on GitHub"
                          service="GitHub"
                          path={
                            "/api/integrations/github/start?returnTo=issues-" +
                            project.id
                          }
                          refresh={resume}
                        />
                      }
                    />
                  ) : tracker === "jira" ? (
                    <JiraConnection
                      compact
                      direct
                      request={request}
                      onSummary={ignoreSummary}
                      afterSave={resume}
                    />
                  ) : (
                    <>
                      <span className="hint">
                        Connect a workspace with a private Linear team.{" "}
                      </span>
                      <Handoff
                        label="Connect"
                        service={trackers[tracker]}
                        path="/api/integrations/linear/start"
                        refresh={resume}
                      />
                    </>
                  )}
                </div>
              ) : (
                <SettingsRow
                  label={destinations[tracker]}
                  value={
                    edit ? (
                      <Select
                        aria-label={destinations[tracker]}
                        disabled={busy || !options?.length}
                        value={selected?.destination ?? null}
                        placeholder={
                          options
                            ? "Choose a destination"
                            : error
                              ? "Unavailable"
                              : "Loading…"
                        }
                        items={Object.fromEntries(
                          (options ?? []).map((o) => [o.destination, o.label]),
                        )}
                        onValueChange={(next) => {
                          const o = options?.find(
                            (o) => o.destination === next,
                          );
                          if (o && o !== selected)
                            change({
                              destination: o.destination,
                              connection: o.connection,
                              mode: "manual",
                            });
                        }}
                      />
                    ) : (
                      project.label
                    )
                  }
                />
              )}
              {(!edit || !!options?.length) && (
                <div className="arc-choices">
                  <h2 id="rule">Create issues</h2>
                  {edit && tracker !== "github" ? (
                    <RadioCards
                      aria-labelledby="rule"
                      layout="list"
                      value={mode}
                      disabled={busy || !selected}
                      options={[
                        {
                          value: "manual",
                          label: modes.manual,
                          description: "Choose which findings become issues.",
                        },
                        {
                          value: "high",
                          label: modes.high,
                          description:
                            "Automatically create issues for confirmed high and critical bugs.",
                        },
                        {
                          value: "all",
                          label: modes.all,
                          description:
                            "Automatically create an issue for every confirmed bug.",
                        },
                      ]}
                      onValueChange={(next) =>
                        change({ mode: next as Settings["mode"] })
                      }
                    />
                  ) : tracker === "github" ? (
                    <p>
                      Manual drafts only. Review and submit each issue on
                      GitHub.
                    </p>
                  ) : (
                    modes[mode]
                  )}
                  {paused &&
                  project.mode !== "manual" &&
                  mode === project.mode ? (
                    <Banner title="Automatic filing is paused because this workspace requires single sign-on." />
                  ) : null}
                </div>
              )}
            </>
          ) : null}
        </SettingsList>
      </div>
      {tracker === "lux" ? null : (
        <>
          {edit &&
          !project.revision &&
          project.tracker === "linear" &&
          selected &&
          !dirty ? (
            <div className="issue-connections">
              <span className="hint">
                Set this team as the project default?
              </span>
              <Button variant="ghost" onClick={() => setExplicit(true)}>
                Use this team
              </Button>
            </div>
          ) : null}
          {!project.active &&
          tracker === project.tracker &&
          !selected &&
          (!edit || !!options?.length) ? (
            <p role="status">
              {edit
                ? "The connection changed. Choose a destination again."
                : "The tracker connection changed."}
            </p>
          ) : null}
          {mode !== "manual" ? (
            <p className="hint" role="status">
              Only newly confirmed findings qualify.{" "}
              {detail
                ? `${count}\u00a0unlinked ${count === 1 ? "finding matched" : "findings matched"} in the last 30 days.`
                : ""}
            </p>
          ) : null}
          <Disclosure className="issue-preview" label="Preview issue contents">
            {example ? (
              <IssueContents issue={example} jira={tracker === "jira"} />
            ) : (
              <p className="hint">
                {detail
                  ? "No unlinked findings in the last 30 days."
                  : "Loading preview…"}
              </p>
            )}
          </Disclosure>
        </>
      )}
      {error ? <p role="alert">{error}</p> : null}
      {dirty ? (
        <EditActions
          busy={busy}
          disabled={tracker !== "lux" && !selected}
          save={() => void save()}
          discard={() => {
            setExplicit(false);
            change(formValues(project));
          }}
        />
      ) : success ? (
        <p role="status">Changes saved.</p>
      ) : null}
    </>
  );
}
