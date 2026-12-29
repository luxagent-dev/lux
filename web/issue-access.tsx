import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { EditActions, trackers, useIssueEdits } from "./issue-settings.tsx";
import { SettingsList, SettingsRow, NativeSelect } from "./ui.tsx";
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
  useIssueEdits(dirty);
  if (!clients || !overview)
    return error ? (
      <p role="alert">{error}</p>
    ) : (
      <p role="status">Loading access…</p>
    );
  if (!client)
    return (
      <div>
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
              <NativeSelect
                aria-label="Connection"
                disabled={dirty || busy}
                value={client.id}
                onChange={(e) => {
                  setClient(e.target.value);
                  reset();
                }}
              >
                {clients.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {clients.some(
                      (other) => other !== c && other.name === c.name,
                    )
                      ? " · " + c.id.slice(0, 8)
                      : ""}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          <SettingsRow
            label="Project"
            value={
              <NativeSelect
                aria-label="Project"
                disabled={dirty || busy}
                value={project.id}
                onChange={(e) => {
                  setProject(e.target.value);
                  reset();
                }}
              >
                {overview.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          <SettingsRow
            label="Issue access"
            value={
              <NativeSelect
                aria-label="Issue access"
                disabled={
                  busy || (!allowed && (!supported || !client.writable))
                }
                value={(change ?? allowed) ? "approve" : "read"}
                onChange={(e) => {
                  setChange(e.target.value === "approve");
                  setSaved(false);
                }}
              >
                <option value="read">Read only</option>
                <option value="approve">Ask each time</option>
              </NativeSelect>
            }
          />
        </SettingsList>
      </div>
      {!supported ? (
        <p className="hint">
          Choose a connected Linear team or Jira space in Issue tracking to
          enable requests.
        </p>
      ) : !client.writable ? (
        <p className="hint">This connection has read access only.</p>
      ) : null}
      <h2 className="settings-subheading">Agent preview</h2>
      <div className="issue-rows">
        <SettingsList>
          <SettingsRow
            label="Issue tracker"
            value={
              project.tracker === "lux"
                ? project.revision
                  ? "Lux only"
                  : "No default"
                : trackers[project.tracker] + " · " + project.label
            }
          />
          <SettingsRow
            label="Create issues"
            value={enabled ? "Ask each time" : "Off"}
          />
          <SettingsRow
            label="Link issues"
            value={
              enabled && project.tracker === "linear" ? "Ask each time" : "Off"
            }
          />
          <SettingsRow label="Change issue settings" value="Off" />
        </SettingsList>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {dirty ? (
        <EditActions save={() => void save()} discard={reset} busy={busy} />
      ) : saved ? (
        <p role="status">Changes saved.</p>
      ) : null}
    </>
  );
}
