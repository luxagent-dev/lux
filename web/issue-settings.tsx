import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { Select } from "./arc/select.tsx";
import { Disclosure, SettingsList, SettingsRow } from "./ui.tsx";
import { PreviousIcon, ServiceLogo } from "./icons.tsx";
import { readFailure } from "./read-error.tsx";
import type { RequestFn } from "./model.ts";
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
  lux: "Lux only",
  linear: "Linear",
  jira: "Jira",
  github: "GitHub",
};
const destinations = {
  linear: "Linear team",
  jira: "Jira space",
  github: "GitHub repository",
};
export function DestinationName({ project: p }: { project: Project }) {
  return (
    <span className="issue-destination">
      {p.tracker === "lux" ? (
        p.revision ? (
          "Lux only"
        ) : (
          "No default"
        )
      ) : (
        <>
          <ServiceLogo service={p.tracker} />
          <span>
            {trackers[p.tracker]} · {p.label}
          </span>
        </>
      )}
    </span>
  );
}

const modes = {
  manual: "Manually",
  high: "High and critical",
  all: "All confirmed",
};

export function useIssueEdits(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const leave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const navigate = (event: Event) => {
      if (
        event.target instanceof Element &&
        (event.type === "click"
          ? event.target.closest('a[href]:not([target="_blank"])')
          : event.target.matches("#workspace-settings-section")) &&
        !window.confirm("Discard unsaved changes?")
      ) {
        event.preventDefault();
        if (event.target instanceof HTMLSelectElement)
          event.target.value = window.location.hash.split("/")[1] ?? "";
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", leave);
    document.addEventListener("click", navigate, true);
    document.addEventListener("change", navigate, true);
    return () => {
      window.removeEventListener("beforeunload", leave);
      document.removeEventListener("click", navigate, true);
      document.removeEventListener("change", navigate, true);
    };
  }, [dirty]);
}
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
    [selected, select] = useState<Project>(),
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
        connect={connect}
        connecting={connecting}
        back={() => select(undefined)}
        saved={(project) => {
          setData({
            ...data,
            projects: data.projects.map((p) =>
              p.id === project.id ? project : p,
            ),
          });
          select(project);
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
        <p role="status">Loading projects…</p>
      ) : (
        <>
          {data.projects.length ? (
            <div className="issue-rows issue-projects">
              <SettingsList label="Projects">
                {data.projects.map((p) => (
                  <SettingsRow
                    key={p.id}
                    label={p.name}
                    onClick={() => select(p)}
                    value={
                      <>
                        <DestinationName project={p} />
                        <span className="issue-mode">
                          {!p.active
                            ? "Connection changed"
                            : p.tracker === "lux" && p.revision
                              ? "No external issues"
                              : p.tracker === "github"
                                ? "Drafts only"
                                : p.mode === "manual"
                                  ? "Manual"
                                  : p.mode === "high"
                                    ? "Auto · High and critical"
                                    : "Auto · All confirmed"}
                        </span>
                      </>
                    }
                  />
                ))}
              </SettingsList>
            </div>
          ) : (
            <p>Add a project to choose its issue tracker.</p>
          )}
          <div className="issue-connections">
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
              <Button onClick={connect}>Manage connections</Button>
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
  connect,
  back,
  saved,
  connecting,
}: {
  connecting: boolean;
  request: RequestFn;
  edit: boolean;
  project: Project;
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
  const { tracker, mode } = draft;
  const [explicit, setExplicit] = useState(false);
  const dirty =
    explicit || JSON.stringify(formValues(project)) !== JSON.stringify(draft);
  useIssueEdits(dirty);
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
    setOptions(undefined);
    void request<Destination[]>(
      "/api/issue-tracking/destinations?tracker=" + tracker,
    )
      .then((value) => {
        if (live) setOptions(value);
      })
      .catch((e) => {
        if (live) setError(readFailure(e).message);
      });
    return () => {
      live = false;
    };
  }, [tracker, request, edit, connecting]);
  const change = (value: Partial<Settings>) => {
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
          <SettingsRow
            label="Issue tracker"
            value={
              edit ? (
                <Select
                  aria-label="Issue tracker"
                  disabled={busy}
                  placeholder="No default"
                  items={trackers}
                  value={
                    !project.revision && project.tracker === "lux" && !dirty
                      ? null
                      : tracker
                  }
                  onValueChange={(next) => {
                    if (
                      !next ||
                      (next === tracker &&
                        (project.revision || dirty || tracker !== "lux"))
                    )
                      return;
                    setExplicit(!project.revision && project.tracker === "lux");
                    change({
                      tracker: next as Tracker,
                      destination: "",
                      connection: "",
                      mode: "manual",
                    });
                  }}
                />
              ) : tracker === "lux" && !project.revision ? (
                "No default"
              ) : (
                trackers[tracker]
              )
            }
          />
          {tracker !== "lux" ? (
            <>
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
                        const o = options?.find((o) => o.destination === next);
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
              <SettingsRow
                label="Create issues"
                value={
                  edit && tracker !== "github" ? (
                    <Select
                      aria-label="Create issues"
                      value={mode}
                      disabled={busy || !selected}
                      items={modes}
                      onValueChange={(next) => {
                        if (next) change({ mode: next as Settings["mode"] });
                      }}
                    />
                  ) : tracker === "github" ? (
                    "Drafts only"
                  ) : (
                    modes[mode]
                  )
                }
              />
            </>
          ) : null}
        </SettingsList>
      </div>
      {tracker === "lux" ? (
        <p className="hint">
          {project.revision || dirty
            ? "Findings stay in Lux."
            : "You can file issues manually from a finding."}
        </p>
      ) : (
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
          {edit && options && !options.length ? (
            <div className="issue-connections">
              <p className="hint">
                {tracker === "linear"
                  ? "Connect a private Linear team or choose another tracker."
                  : tracker === "github"
                    ? "Give Lux access to a private repository or choose another tracker."
                    : "Connect Jira to choose a space."}
              </p>
              <Button onClick={connect}>Manage connections</Button>
            </div>
          ) : null}
          {!project.active && tracker === project.tracker && !selected ? (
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
