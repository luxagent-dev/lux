import { useCallback, useState } from "react";
import type { RepositoryTestsStatus } from "../src/repository-tests.ts";
import type { RequestFn } from "./model.ts";
import { ReadError, useRead } from "./read-error.tsx";
import { SettingsRow, SettingsSwitch } from "./ui.tsx";

const LABEL = "Run this repository's tests";

/** Whether Lux may run the repository's own tests, as one settings row. */
export function RepositoryTests({
  readOnly,
  projectId,
  request,
}: {
  readOnly: boolean;
  projectId: string;
  request: RequestFn;
}) {
  const [status, setStatus] = useState<RepositoryTestsStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    async (signal: AbortSignal) => {
      const value = await request<RepositoryTestsStatus>(
        `/api/projects/${projectId}/repository-tests`,
      );
      if (!signal.aborted) setStatus(value);
    },
    [projectId, request],
  );
  const readError = useRead(load, "Could not load the test setting.");
  const enabled = !!status?.settings.enabled;
  const save = async (next: boolean) => {
    setBusy(true);
    setError("");
    try {
      setStatus(
        await request<RepositoryTestsStatus>(
          `/api/projects/${projectId}/repository-tests`,
          "PUT",
          { enabled: next },
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save this setting.",
      );
    } finally {
      setBusy(false);
    }
  };
  // Someone who left it on before it became unavailable can still turn it off.
  const editable = !!status && !readOnly && (status.available || enabled);
  return (
    <>
      {editable ? (
        <SettingsSwitch
          label={LABEL}
          checked={enabled}
          disabled={busy}
          onCheckedChange={(next) => void save(next)}
        />
      ) : (
        <SettingsRow
          label={LABEL}
          value={
            status ? (
              enabled ? (
                "On"
              ) : (
                (status.reason ?? "Off")
              )
            ) : readError ? null : (
              <span role="status">Loading…</span>
            )
          }
        />
      )}
      {error ? (
        <div className="settings-row-error" role="alert">
          {error}
        </div>
      ) : null}
      {readError ? (
        <div className="settings-row-error">
          <ReadError {...readError} />
        </div>
      ) : null}
    </>
  );
}
