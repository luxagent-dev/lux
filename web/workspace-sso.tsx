import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Banner } from "@cloudflare/kumo/components/banner";
import type { RequestFn } from "./model.ts";
type Status = { configured: boolean; required: boolean };
export function WorkspaceSsoSettings({
  request,
  directoryEnabled = false,
}: {
  request: RequestFn;
  directoryEnabled?: boolean;
}) {
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revoked, setRevoked] = useState(false);
  useEffect(() => {
    let live = true;
    void request<Status>("/api/workspace/sso")
      .then((value) => {
        if (live) setStatus(value);
      })
      .catch((cause) => {
        if (live) setError(cause.message);
      });
    return () => {
      live = false;
    };
  }, [request]);
  return (
    <section aria-label="Company sign-in">
      <h3>Company sign-in</h3>
      {error ? <Banner variant="error">{error}</Banner> : null}
      {status?.configured ? (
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
              <Button
                disabled={busy || revoked}
                onClick={() => {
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
                {status.required ? "Stop requiring SSO" : "Require company SSO"}
              </Button>
            ) : null}
            {status.required ? (
              <Button
                disabled={busy || revoked}
                onClick={() => {
                  if (
                    !window.confirm(
                      "Require everyone to sign out and sign in again? Active work and service accounts will continue.",
                    )
                  )
                    return;
                  setBusy(true);
                  setError("");
                  void request("/api/workspace/sso/revoke-sessions", "POST", {})
                    .then(() => setRevoked(true))
                    .catch((cause) => setError(cause.message))
                    .finally(() => setBusy(false));
                }}
              >
                Revoke workspace sessions
              </Button>
            ) : null}
          </div>
          {revoked ? (
            <p role="status">Sign out and sign in again to continue.</p>
          ) : null}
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
