import { useState } from "react";
import { JiraRecovery } from "./jira-recovery.tsx";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import type { previewIssue } from "../src/issue-tracking.ts";
import type { RequestFn } from "./model.ts";
import { Button, LinkButton } from "./arc/button.tsx";
import { Input } from "./arc/field.tsx";
import { ServiceLogo } from "./icons.tsx";
import { ConfirmDialog } from "./confirmation.tsx";
import { Disclosure } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { IssueContents, trackers } from "./issue-settings.tsx";
import { readFailure } from "./read-error.tsx";

type Preview = Awaited<ReturnType<typeof previewIssue>>;
type Choice = { id: string; identifier: string; title: string };
export function RoutedIssue({
  tracker,
  finding,
  request,
  primary,
}: {
  tracker: "linear" | "jira" | "github";
  finding: { id: string; projectId: string };
  request: RequestFn;
  primary: boolean;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    // The tracker that just answered it has no issue for this finding.
    [clear, setClear] = useState<"linear" | "jira">(),
    [clearing, setClearing] = useState(false),
    [preview, setPreview] = useState<Preview>(),
    [query, setQuery] = useState(""),
    [results, setResults] = useState<Choice[]>();
  const path = "/api/projects/" + finding.projectId + "/issue";
  const load = () =>
    request<Preview>(path + "-preview", "POST", { findingId: finding.id });
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setClear(undefined);
    try {
      await action();
    } catch (e) {
      setError(readFailure(e).message);
    } finally {
      setBusy(false);
    }
  };
  const review = () =>
    void perform(async () => {
      setOpen(true);
      setPreview(undefined);
      setResults(undefined);
      setQuery("");
      const value = await load();
      if (value.route.tracker !== tracker)
        throw new Error("The tracker changed. Reload this finding.");
      setPreview(value);
    });
  const submit = (
    issueId?: string,
    jiraKey?: string,
    clear?: "linear" | "jira",
  ) =>
    void perform(async () => {
      const result = await request<{ draft?: string }>(path, "POST", {
        findingId: finding.id,
        preview: preview?.preview,
        issueId,
        jiraKey,
        clear,
      }).catch(async (e) => {
        const current = await load().catch(() => undefined);
        if (current?.route.tracker === tracker) setPreview(current);
        if (current?.link) return { draft: undefined };
        if (current?.pending)
          setClear((e as { clear?: "linear" | "jira" }).clear);
        throw e;
      });
      if (result.draft) {
        window.location.assign(result.draft);
        return;
      }
      setPreview(await load());
    });
  const search = () =>
    void perform(async () => {
      setResults(
        await request<Choice[]>(
          `/api/findings/${finding.id}/linear/search`,
          "POST",
          { query },
        ),
      );
    });
  const close = () => {
    if (!busy) setOpen(false);
  };
  const link = preview?.link;
  const name = trackers[tracker];
  const ready = preview?.route.active && !link;
  return (
    <>
      {link ? (
        <LinkButton href={link.url} target="_blank" rel="noreferrer">
          {link.key}
        </LinkButton>
      ) : (
        <Button
          icon={<ServiceLogo service={tracker} />}
          variant={primary ? "primary" : "secondary"}
          onClick={review}
        >
          {name} {tracker === "github" ? "draft" : "issue"}
        </Button>
      )}
      {open ? (
        <Dialog.Root
          open
          disablePointerDismissal={busy}
          onOpenChange={(v) => {
            if (!v) close();
          }}
        >
          <DialogFrame
            id="project-issue"
            title={name + " issue"}
            onClose={close}
            footer={
              <>
                {clear ? (
                  <Button onClick={() => setClearing(true)}>
                    Clear request
                  </Button>
                ) : (
                  <Button onClick={close} disabled={busy}>
                    {link ? "Close" : "Cancel"}
                  </Button>
                )}
                {link ? (
                  <LinkButton href={link.url} target="_blank" rel="noreferrer">
                    Open {link.key}
                  </LinkButton>
                ) : ready ? (
                  <Button
                    variant="primary"
                    loading={busy}
                    onClick={() => submit()}
                  >
                    {tracker === "github"
                      ? "Open GitHub draft"
                      : preview.pending
                        ? "Check for issue"
                        : "Create " + name + " issue"}
                  </Button>
                ) : null}
              </>
            }
          >
            {link ? (
              <p role="status">Linked to {link.key}</p>
            ) : preview ? (
              <div className="issue-review">
                <div className="issue-destination">{preview.route.label}</div>
                {ready ? (
                  <IssueContents
                    issue={preview.issue}
                    jira={tracker === "jira"}
                  />
                ) : (
                  <p role="alert">Check the connection in Issue tracking.</p>
                )}
                {preview.delivery === "pending" && !preview.pending ? (
                  <p role="status">Automatic filing is queued.</p>
                ) : preview.delivery === "failed" && !preview.pending ? (
                  <p role="status">
                    Automatic filing failed. You can file this issue manually.
                  </p>
                ) : preview.delivery === "skipped" && !preview.pending ? (
                  <Banner
                    role="status"
                    title={
                      "Lux skipped automatic filing." +
                      (preview.skippedForSso
                        ? " This workspace requires single sign-on."
                        : "")
                    }
                  />
                ) : null}
                {preview.pending && tracker !== "jira" ? (
                  <p className="hint">
                    A previous request is unconfirmed. Check for the original
                    issue before linking.
                  </p>
                ) : null}
                {ready && tracker === "jira" && preview.pending ? (
                  <JiraRecovery
                    busy={busy}
                    link={(key) => submit(undefined, key)}
                  />
                ) : null}
                {ready && tracker === "linear" ? (
                  <Disclosure
                    className="issue-preview"
                    label="Link an existing issue"
                  >
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        search();
                      }}
                    >
                      <Input
                        label="Issue title"
                        value={query}
                        onValueChange={(v) => {
                          setQuery(v);
                          setResults(undefined);
                        }}
                        minLength={3}
                        maxLength={100}
                        required
                        busy={busy}
                      />
                      <Button
                        type="submit"
                        disabled={busy || query.trim().length < 3}
                      >
                        Search Linear
                      </Button>
                    </form>
                    {results?.length === 0 ? (
                      <p role="status">No issues found.</p>
                    ) : null}
                    {results?.map((item) => (
                      <div className="issue-match" key={item.id}>
                        <span>{item.title}</span>
                        <Button disabled={busy} onClick={() => submit(item.id)}>
                          Link {item.identifier}
                        </Button>
                      </div>
                    ))}
                  </Disclosure>
                ) : null}
              </div>
            ) : busy ? (
              <p role="status">Loading issue…</p>
            ) : null}
            {error ? <p role="alert">{error}</p> : null}
          </DialogFrame>
        </Dialog.Root>
      ) : null}
      {clear && clearing ? (
        <ConfirmDialog
          confirmation={{
            title: "Clear this request?",
            description: `If ${trackers[clear]} did create the issue, filing again makes a duplicate.`,
            action: "Clear request",
            destructive: true,
          }}
          close={(confirmed) => {
            setClearing(false);
            if (confirmed) submit(undefined, undefined, clear);
          }}
        />
      ) : null}
    </>
  );
}
