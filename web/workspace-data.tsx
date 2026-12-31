import { ConfirmDialog } from "./confirmation.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState } from "react";
import { workspaceApi } from "./workspace-api.ts";
import { Button } from "@cloudflare/kumo/components/button";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input } from "@cloudflare/kumo/components/input";
import { SettingsSurface } from "./ui.tsx";
import type { RequestFn } from "./model.ts";
import type { WorkspaceDataView } from "../src/workspace-data-inputs.ts";
type Job = {
  id: string;
  runId: string;
  state: "stopping" | "deleting" | "blocked" | "complete";
  phase: string;
  artifactsDeleted: number;
  providerTotal: number;
  providerConfirmed: number;
  recordsDeleted: number;
  lastError: string | null;
};
type Jobs = { jobs: Job[]; nextCursor: string | null };
const fields = {
  retainScreenshots: "Save screenshots",
  retainRecordings: "Save recordings",
  retainGeneratedFiles: "Save generated files",
  redactEmails: "Redact email addresses in saved text",
} as const;
export function WorkspaceDataDialog({
  request,
  close,
  refresh,
}: {
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const [data, setData] = useState<WorkspaceDataView>();
  const [jobs, setJobs] = useState<Jobs>({ jobs: [], nextCursor: null });
  const [deletion, setDeletion] = useState<string>();
  const [runId, setRunId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const loadJobs = async (cursor?: string) => {
    const page = await request<Jobs>(
      `/api/workspace/data/deletions${cursor ? `?cursor=${cursor}` : ""}`,
    );
    setJobs((previous) => ({
      ...page,
      jobs: cursor ? [...previous.jobs, ...page.jobs] : page.jobs,
    }));
  };
  const load = useCallback(
    (signal: AbortSignal) =>
      Promise.all([
        request<WorkspaceDataView>("/api/workspace/data"),
        request<Jobs>("/api/workspace/data/deletions"),
      ]).then(([data, jobs]) => {
        if (!signal.aborted) {
          setData(data);
          setJobs(jobs);
        }
      }),
    [request],
  );
  const readError = useRead(load);
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  };
  if (!data)
    return (
      <SettingsSurface
        id="workspace-data-dialog"
        title="Data controls"
        close={close}
      >
        {readError ? (
          <ReadError {...readError} />
        ) : (
          <p role="status">Loading data controls…</p>
        )}
      </SettingsSurface>
    );
  return (
    <SettingsSurface
      id="workspace-data-dialog"
      title="Data controls"
      close={close}
    >
      {error ? <Banner variant="error">{error}</Banner> : null}
      {error.includes("Data controls changed") ? (
        <Button
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              setData(await request<WorkspaceDataView>("/api/workspace/data"));
              setSaved(false);
            })
          }
        >
          Load latest settings
        </Button>
      ) : null}
      <form
        className="workspace-data-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          void perform(async () => {
            const { revision, ...settings } = data;
            setData(
              await request<WorkspaceDataView>("/api/workspace/data", "PUT", {
                ...settings,
                expectedRevision: revision,
              }),
            );
            await refresh();
            setSaved(true);
          });
        }}
      >
        <h3>Saved evidence</h3>
        <Input
          label="Evidence retention (days)"
          type="number"
          min={1}
          max={365}
          value={String(data.evidenceDays)}
          disabled={busy}
          onValueChange={(value) => {
            setData({ ...data, evidenceDays: Number(value) });
            setSaved(false);
          }}
        />
        {Object.entries(fields).map(([key, label]) => (
          <Checkbox
            key={key}
            label={label}
            checked={data[key as keyof typeof fields]}
            disabled={busy}
            onCheckedChange={(checked) => {
              setData({ ...data, [key]: checked });
              setSaved(false);
            }}
          />
        ))}
        <p>
          Privacy settings apply to new evidence. Live test data still goes to
          your model provider.
        </p>
        <div className="actions">
          <Button type="submit" disabled={busy}>
            Save data controls
          </Button>
          {saved ? <p role="status">Data controls saved.</p> : null}
        </div>
      </form>
      <form
        className="workspace-data-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setDeletion(runId);
        }}
      >
        <h3>Delete run data</h3>
        <Input
          label="Run ID"
          value={runId}
          onValueChange={setRunId}
          required
          pattern="[a-fA-F0-9-]{36}"
          disabled={busy}
        />
        {runId ? (
          <a
            href={workspaceApi(`/api/runs/${encodeURIComponent(runId)}/export`)}
          >
            Download run data
          </a>
        ) : null}
        <div className="actions">
          <Button type="submit" disabled={busy || !runId}>
            Delete run data
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={() => void perform(() => loadJobs())}
          >
            Refresh deletion status
          </Button>
        </div>
      </form>
      {deletion && (
        <ConfirmDialog
          confirmation={{
            title: `Delete run ${deletion}?`,
            description:
              "This stops the run and permanently removes its records, saved files and provider sessions. Billing and audit records stay. Copies sent to other services stay there.",
            action: "Delete run",
            destructive: true,
          }}
          close={(accepted) => {
            setDeletion(undefined);
            if (accepted && deletion === runId && !busy)
              void perform(async () => {
                await request("/api/workspace/data/deletions", "POST", {
                  runId: deletion,
                });
                setRunId("");
                await loadJobs();
                await refresh();
              });
          }}
        />
      )}
      <div
        className="record-list"
        role="region"
        aria-label="Data deletion requests"
      >
        {jobs.jobs.map((job) => (
          <div key={job.id} className="record-row">
            <div>
              <p>
                Run <span className="run-data-id">{job.runId}</span>
              </p>
              <p>
                {job.state === "complete"
                  ? "Deleted"
                  : job.state === "blocked"
                    ? "Needs attention"
                    : job.state === "stopping"
                      ? "Waiting for cleanup"
                      : `Deleting ${job.phase}`}
              </p>
              <p>
                {job.artifactsDeleted} files deleted; {job.providerConfirmed} of{" "}
                {job.providerTotal} provider sessions confirmed;{" "}
                {job.recordsDeleted} records deleted.
              </p>
              {job.lastError ? <p role="status">{job.lastError}</p> : null}
            </div>
            {job.state !== "complete" ? (
              <Button
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    await request(
                      `/api/workspace/data/deletions/${job.id}/retry`,
                      "POST",
                      {},
                    );
                    await loadJobs();
                  })
                }
              >
                Retry deletion
              </Button>
            ) : null}
          </div>
        ))}
        {!jobs.jobs.length ? <p>No deletion requests.</p> : null}
      </div>
      {jobs.nextCursor ? (
        <Button
          disabled={busy}
          onClick={() => void perform(() => loadJobs(jobs.nextCursor!))}
        >
          Load older requests
        </Button>
      ) : null}
    </SettingsSurface>
  );
}
