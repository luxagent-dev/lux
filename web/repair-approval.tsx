import { Dialog } from "@cloudflare/kumo/components/dialog";
import { useState } from "react";
import { Button } from "./arc/button.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import type { ForkPreview } from "../src/repair-approval.ts";
import type { RequestFn } from "./model.ts";

export function RepairApproval({
  request,
  findingId,
  runId,
  refresh,
}: {
  request: RequestFn;
  findingId: string;
  runId: string;
  refresh: (error?: string) => Promise<void>;
}) {
  const [preview, setPreview] = useState<ForkPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => {
    setPreview(undefined);
    setError("");
  };
  const submit = async (approval?: string) => {
    setBusy(true);
    setError("");
    try {
      const result = await request<ForkPreview>(
        `/api/findings/${findingId}/repair`,
        "POST",
        {
          publisher: "lux-qa",
          runId,
          ...(approval
            ? { action: "publish", approval }
            : { action: "review" }),
        },
      );
      if (approval) {
        close();
        await refresh();
      } else setPreview(result);
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : "Could not open this fix.";
      if ((cause as { status?: number })?.status === 409) {
        close();
        await refresh(message);
      } else setError(message);
    } finally {
      setBusy(false);
    }
  };
  const failure = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );
  return (
    <>
      <Button loading={!preview && busy} onClick={() => void submit()}>
        Review fix
      </Button>
      {!preview && failure}
      {preview && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && !busy) close();
          }}
        >
          <DialogFrame
            id="review-public-fix"
            wide
            title={preview.title}
            onClose={close}
            closeDisabled={busy}
            description={`@lux-qa will open a public draft pull request in ${preview.repository} against ${preview.baseBranch}. Anyone can see the files and evidence.`}
            footer={
              <>
                <Button variant="ghost" onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  loading={busy}
                  onClick={() => void submit(preview.approval)}
                >
                  Publish as @lux-qa
                </Button>
              </>
            }
          >
            {failure}
            <details>
              <summary>Branch and commit details</summary>
              <pre>
                {preview.baseBranch} · {preview.baseSha}
                {"\n"}lux-qa:{preview.branch}
                {"\n\n"}
                {preview.title}
                {preview.credit.trailer}
              </pre>
              {Object.entries(preview.credit.identities).map(
                ([role, person]) => (
                  <p key={role}>
                    {role === "author" ? "Author" : "Committer"} · {person.name}{" "}
                    &lt;{person.email}&gt;
                  </p>
                ),
              )}
            </details>
            <details>
              <summary>Pull request description</summary>
              <pre>{preview.body}</pre>
            </details>
            {preview.files.map((file) => (
              <details key={file.path} open>
                <summary>
                  {file.path} · {file.mode}
                </summary>
                <pre>
                  {new TextDecoder().decode(
                    Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0)),
                  )}
                </pre>
              </details>
            ))}
            {(["before", "after"] as const).map((phase) => {
              const media = preview.media[phase];
              const label = phase === "before" ? "Before" : "After";
              return (
                <figure key={phase} className="finding-evidence-preview">
                  <figcaption>
                    {label} · {media.path}
                  </figcaption>
                  {preview.kind === "image" ? (
                    <img
                      alt={label}
                      src={"data:image/png;base64," + media.content}
                    />
                  ) : (
                    <video
                      controls
                      playsInline
                      width="100%"
                      aria-label={label}
                      src={"data:video/mp4;base64," + media.content}
                    />
                  )}
                </figure>
              );
            })}
          </DialogFrame>
        </Dialog.Root>
      )}
    </>
  );
}
