import { ConfirmAction } from "./confirmation.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Banner } from "@cloudflare/kumo/components/banner";
import type { RequestFn } from "./model.ts";
type Status = { configured: boolean; required: boolean };
export function WorkspaceSsoSettings({
  request,
  directoryEnabled = false,
  onSessionsRevoked,
}: {
  request: RequestFn;
  directoryEnabled?: boolean;
  onSessionsRevoked: () => void;
}) {
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    (signal: AbortSignal) =>
      request<Status>("/api/workspace/sso").then((value) => {
        if (!signal.aborted) setStatus(value);
      }),
    [request],
  );
  const readError = useRead(load);
  return (
    <section aria-label="Company sign-in">
      <h3>Company sign-in</h3>
      {error ? <Banner variant="error">{error}</Banner> : null}
      {readError ? (
        <ReadError {...readError} />
      ) : status?.configured ? (
        <>
          <p>
            {status.required
              ? "Company SSO is required."
              : "Company SSO is connected."}
          </p>
          {!status.required ? (
            <p>Enabling SSO requires everyone to sign out and sign in again.</p>
          ) : null}
          <div className="actions">
            {!directoryEnabled ? (
              <ConfirmAction
                title={`${status.required ? "Stop requiring company SSO?" : "Require company SSO?"}`}
                description={`${status.required ? "Members can sign in without company SSO." : "Everyone must sign out and sign in again."}`}
                action="Confirm change"
                onConfirm={() => {
                  setBusy(true);
                  setError("");
                  void request<Status>("/api/workspace/sso", "PUT", {
                    required: !status.required,
                  })
                    .then((value) => setStatus({ ...status, ...value }))
                    .catch((cause) => setError(cause.message))
                    .finally(() => setBusy(false));
                }}
              >
                {(ask) => (
                  <Button disabled={busy} type="button" onClick={ask}>
                    {status.required
                      ? "Stop requiring SSO"
                      : "Require company SSO"}
                  </Button>
                )}
              </ConfirmAction>
            ) : null}
            {status.required ? (
              <ConfirmAction
                destructive
                title={`Revoke workspace sessions?`}
                description={`Everyone must sign in again. Active work and service accounts will continue.`}
                action="Revoke sessions"
                onConfirm={() => {
                  setBusy(true);
                  setError("");
                  void request("/api/workspace/sso/revoke-sessions", "POST", {})
                    .then(() => {
                      onSessionsRevoked();
                    })
                    .catch((cause) => setError(cause.message))
                    .finally(() => setBusy(false));
                }}
              >
                {(ask) => (
                  <Button disabled={busy} type="button" onClick={ask}>
                    Revoke workspace sessions
                  </Button>
                )}
              </ConfirmAction>
            ) : null}
          </div>
        </>
      ) : (
        <p>
          {status
            ? "Ask your Lux administrator to connect your identity provider."
            : "Loading company sign-in…"}
        </p>
      )}
    </section>
  );
}
