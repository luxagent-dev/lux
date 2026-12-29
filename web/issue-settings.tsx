import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { NativeSelect, SettingsList, SettingsRow } from "./ui.tsx";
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
      <span className="hint">Unsaved changes</span>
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
  const [data, setData] = useState<Overview>(),
    [selected, select] = useState<Project>(),
    [error, setError] = useState("");
  useEffect(() => {
    if (connecting) return;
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
  }, [request, connecting]);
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
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">Loading projects…</p>
      ) : (
        <>
          {data.projects.length ? (
            <div className="issue-rows">
              <SettingsList label="Projects">
                {data.projects.map((p) => (
                  <SettingsRow
                    key={p.id}
                    label={p.name}
                    onClick={() => select(p)}
                    value={
                      <>
                        <span className="issue-destination">
                          {p.tracker === "lux" ? null : (
                            <ServiceLogo service={p.tracker} />
                          )}
                          {p.tracker === "lux"
                            ? p.revision
                              ? "Lux only"
                              : "No default"
                            : trackers[p.tracker] + " · " + p.label}
                        </span>
                        <span className="hint issue-mode">
                          {!p.active
                            ? "Connection changed"
                            : p.tracker === "lux" && p.revision
                              ? "Automatic creation off"
                              : p.tracker === "github"
                                ? "Drafts only"
                                : p.mode === "manual"
                                  ? "Manual creation"
                                  : p.mode === "high"
                                    ? "High and critical confirmed findings"
                                    : "All confirmed findings"}
                        </span>
                      </>
                    }
                  />
                ))}
              </SettingsList>
            </div>
          ) : (
            <p className="hint">Add a project to choose its issue tracker.</p>
          )}
          <div className="issue-actions">
            <span className="hint">
              {Object.values(data.connected).some(Boolean)
                ? "Connected to "
                : ""}
              {Object.entries(data.connected)
                .filter(([, name]) => name)
                .map(([key]) => trackers[key as Tracker])
                .join(", ") || "No trackers connected"}
            </span>
            {edit ? (
              <Button variant="ghost" onClick={connect}>
                Manage connections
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
      <div>
        <Button
          variant="ghost"
          icon={<PreviousIcon />}
          disabled={busy}
          onClick={() => {
            if (!dirty) back();
            else setError("Save or discard your changes first.");
          }}
        >
          Issue tracking
        </Button>
      </div>
      <h1 id="workspace-settings-title">{project.name}</h1>
      <div className="issue-rows">
        <SettingsList>
          <SettingsRow
            label="Issue tracker"
            value={
              edit ? (
                <NativeSelect
                  aria-label="Issue tracker"
                  disabled={busy}
                  value={
                    !project.revision && project.tracker === "lux" && !dirty
                      ? ""
                      : tracker
                  }
                  onChange={(e) => {
                    setExplicit(!project.revision && project.tracker === "lux");
                    change({
                      tracker: e.target.value as Tracker,
                      destination: "",
                      connection: "",
                      mode: "manual",
                    });
                  }}
                >
                  {!project.revision && project.tracker === "lux" ? (
                    <option disabled value="">
                      No default
                    </option>
                  ) : null}
                  {Object.entries(trackers).map(([key, name]) => (
                    <option key={key} value={key}>
                      {name}
                    </option>
                  ))}
                </NativeSelect>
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
                    <NativeSelect
                      aria-label={destinations[tracker]}
                      disabled={busy || !options?.length}
                      value={selected?.destination ?? ""}
                      onChange={(e) => {
                        const o = options?.find(
                          (o) => o.destination === e.target.value,
                        );
                        if (o)
                          change({
                            destination: o.destination,
                            connection: o.connection,
                            mode: "manual",
                          });
                      }}
                    >
                      <option value="" disabled>
                        {options ? "Choose a destination" : "Loading…"}
                      </option>
                      {options?.map((o) => (
                        <option key={o.destination} value={o.destination}>
                          {o.label}
                        </option>
                      ))}
                    </NativeSelect>
                  ) : (
                    project.label
                  )
                }
              />
              <SettingsRow
                label="Create issues"
                value={
                  edit && tracker !== "github" ? (
                    <NativeSelect
                      aria-label="Create issues"
                      value={mode}
                      disabled={busy || !selected}
                      onChange={(e) =>
                        change({ mode: e.target.value as Settings["mode"] })
                      }
                    >
                      {Object.entries(modes).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </NativeSelect>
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
            : "Choose a tracker or file issues manually from a finding."}
        </p>
      ) : (
        <>
          {edit &&
          !project.revision &&
          project.tracker === "linear" &&
          selected &&
          !dirty ? (
            <div className="issue-actions">
              <span className="hint">
                Keep this team as the project's only destination?
              </span>
              <Button variant="ghost" onClick={() => setExplicit(true)}>
                Use this team
              </Button>
            </div>
          ) : null}
          {edit && options && !options.length ? (
            <div>
              <p className="hint">
                {tracker === "linear"
                  ? "Only private Linear teams are available here. Connect a workspace with a private team or choose another tracker."
                  : tracker === "github"
                    ? "Give Lux access to a private repository or choose another tracker."
                    : "Connect Jira to choose a space."}
              </p>
              <Button onClick={connect}>Manage connections</Button>
            </div>
          ) : null}
          {!project.active && tracker === project.tracker && !selected ? (
            <p role="status">
              The connection changed. Choose a destination again.
            </p>
          ) : null}
          {mode !== "manual" ? (
            <p className="hint" role="status">
              Only new confirmations qualify.{" "}
              {detail
                ? `${count} unlinked ${count === 1 ? "finding matched" : "findings matched"} in the last 30 days.`
                : ""}
            </p>
          ) : null}
          <details className="issue-preview">
            <summary>Preview issue contents</summary>
            {example ? (
              <IssueContents issue={example} jira={tracker === "jira"} />
            ) : (
              <p className="hint">
                {detail
                  ? "No unlinked findings in the last 30 days."
                  : "Loading preview…"}
              </p>
            )}
          </details>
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
