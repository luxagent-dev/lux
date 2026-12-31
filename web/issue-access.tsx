import { useUnsavedChanges } from "./use-unsaved-changes";
import RadioCards from "./uiarc/radio-cards/radio-cards";
import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { trackerName, EditActions } from "./issue-settings.tsx";
import { Select } from "./arc/select.tsx";
import { SettingsList, SettingsRow } from "./ui.tsx";
import { readFailure } from "./read-error.tsx";
import type { RequestFn } from "./model.ts";
import type { issueSettings } from "../src/issue-tracking.ts";
import type { issueClients } from "../src/issue-access.ts";
type Clients = Awaited<ReturnType<typeof issueClients>>;
type Overview = Awaited<ReturnType<typeof issueSettings>>;

export function IssueAccess({
  request,
  connect,
}: {
  request: RequestFn;
  connect: () => void;
}) {
  const [clients, setClients] = useState<Clients>(),
    [overview, setOverview] = useState<Overview>();
  const [projectId, setProject] = useState(""),
    [clientId, setClient] = useState("");
  const [change, setChange] = useState<boolean>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [saved, setSaved] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([
      request<Clients>("/api/issue-access"),
      request<Overview>("/api/issue-tracking"),
    ])
      .then(([list, data]) => {
        if (live) {
          setClients(list);
          setOverview(data);
        }
      })
      .catch((e) => {
        if (live) setError(readFailure(e).message);
      });
    return () => {
      live = false;
    };
  }, [request]);
  const project =
    overview?.projects.find((p) => p.id === projectId) ?? overview?.projects[0];
  const client = clients?.find((c) => c.id === clientId) ?? clients?.[0];
  const allowed = !!(project && client?.projects.includes(project.id));
  const dirty = change !== undefined && change !== allowed;
  useUnsavedChanges(dirty);
  if (!clients || !overview)
    return error ? (
      <p role="alert">{error}</p>
    ) : (
      <p role="status">Loading access…</p>
    );
  if (!client)
    return (
      <div className="issue-connections">
        <p>No agent connections with read access.</p>
        <Button onClick={connect}>Agent access</Button>
      </div>
    );
  if (!project) return <p>Add a project to manage issue access.</p>;
  const supported =
    project.active &&
    !!project.revision &&
    ["linear", "jira"].includes(project.tracker);
  const enabled = supported && client.writable && (change ?? allowed);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      setClients(
        await request<Clients>(
          `/api/projects/${project.id}/issue-access`,
          "PUT",
          { revision: project.revision, accessId: client.id, allowed: change },
        ),
      );
      setChange(undefined);
      setSaved(true);
    } catch (e) {
      setError(readFailure(e).message);
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setChange(undefined);
    setSaved(false);
    setError("");
  };
  return (
    <>
      <div className="issue-rows">
        <SettingsList>
          <SettingsRow
            label="Connection"
            value={
              <Select
                aria-label="Connection"
                value={client.id}
                disabled={dirty || busy}
                items={Object.fromEntries(
                  clients.map((c) => [
                    c.id,
                    clients.some(
                      (other) => other !== c && other.name === c.name,
                    )
                      ? c.name + " · " + c.id.slice(0, 8)
                      : c.name,
                  ]),
                )}
                onValueChange={(value) => {
                  if (value) {
                    setClient(value);
                    reset();
                  }
                }}
              />
            }
          />
          <SettingsRow
            label="Project"
            value={
              <Select
                aria-label="Project"
                value={project.id}
                disabled={dirty || busy}
                items={Object.fromEntries(
                  overview.projects.map((p) => [p.id, p.name]),
                )}
                onValueChange={(value) => {
                  if (value) {
                    setProject(value);
                    reset();
                  }
                }}
              />
            }
          />
          <div className="arc-choices">
            <h2>Issue access</h2>
            <RadioCards
              layout="list"
              aria-label="Issue access"
              value={(change ?? allowed) ? "approve" : "read"}
              disabled={busy || (!allowed && (!supported || !client.writable))}
              options={[
                { value: "read", label: "Read only" },
                { value: "approve", label: "Ask each time" },
              ]}
              onValueChange={(value) => {
                if (value) {
                  setChange(value === "approve");
                  setSaved(false);
                }
              }}
            />
          </div>
        </SettingsList>
      </div>
      {!supported ? (
        <p className="hint">
          Choose a Linear team or Jira space in Issue tracking to enable
          requests.
        </p>
      ) : !client.writable ? (
        <p className="hint">This connection has read access only.</p>
      ) : null}
      <section
        className="issue-permissions"
        aria-labelledby="issue-permissions-title"
      >
        <h2 id="issue-permissions-title" className="settings-subheading">
          Agent permissions
        </h2>
        <p className="hint">
          {trackerName(project)}
          {project.tracker === "lux" ? "" : " · " + project.label}
        </p>
        <ul className="connection-permissions">
          <li>
            {enabled
              ? project.tracker === "linear"
                ? "Must ask to create or link issues."
                : "Must ask to create issues."
              : "Can’t create or link issues."}
          </li>
          {enabled && project.tracker === "jira" ? (
            <li>Can’t link Jira issues.</li>
          ) : null}
          <li>Can’t change issue settings.</li>
        </ul>
      </section>
      {error ? <p role="alert">{error}</p> : null}
      {dirty ? (
        <EditActions save={() => void save()} discard={reset} busy={busy} />
      ) : saved ? (
        <p role="status">Changes saved.</p>
      ) : null}
    </>
  );
}
