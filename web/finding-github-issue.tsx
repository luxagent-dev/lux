import { useEffect, useState } from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input, InputArea } from "./arc/field.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { ReviewMarkdown } from "./review-markdown.tsx";
import type { RequestFn } from "./model.ts";
import { ServiceLogo } from "./icons.tsx";
import {
  githubIssueDraft,
  githubIssueRepository,
  githubIssueRepositoryMessage,
  issueAllowedIn,
  privateIssueMessage,
  type GithubIssueReport,
} from "../src/github-issue-draft.ts";

type ReportState =
  | { phase: "loading" }
  | { phase: "failed"; error: string }
  | { phase: "ready"; report: GithubIssueReport };
// Loading -> ready/failed; failed + retry -> loading. Editing a repository
// derives a new destination synchronously. Opening it never claims publication.
export function FindingGithubIssueDialog({
  id,
  request,
  close,
}: {
  id: string;
  request: RequestFn;
  close: () => void;
}) {
  const [state, setState] = useState<ReportState>({ phase: "loading" }),
    [attempt, setAttempt] = useState(0);
  const [repository, setRepository] = useState(""),
    [touched, setTouched] = useState(false);
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    let current = true;
    setState({ phase: "loading" });
    void request<GithubIssueReport>(`/api/findings/${id}/github-issue`)
      .then((report) => {
        if (current) {
          setState({ phase: "ready", report });
          setRepository(report.repository || "");
        }
      })
      .catch((cause) => {
        if (current)
          setState({
            phase: "failed",
            error:
              cause instanceof Error
                ? cause.message
                : "Could not load the report.",
          });
      });
    return () => {
      current = false;
    };
  }, [id, request, attempt]);
  const parsed = githubIssueRepository(repository);
  const refused =
    state.phase === "ready" &&
    !!parsed &&
    !issueAllowedIn(state.report, parsed);
  const draft =
    state.phase === "ready" && parsed && !refused
      ? githubIssueDraft(state.report, parsed)
      : undefined;
  const needsCopy =
    state.phase === "ready" &&
    !(
      draft ||
      githubIssueDraft(
        { ...state.report, privateRepository: undefined },
        "owner/repository",
      )
    ).bodyIncluded;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="finding-github-issue"
        title="GitHub issue"
        headingIcon={<ServiceLogo service="github" />}
        onClose={close}
        footer={
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            {draft ? (
              <LinkButton
                variant="primary"
                href={draft.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open GitHub draft
              </LinkButton>
            ) : (
              <Button variant="primary" disabled>
                Open GitHub draft
              </Button>
            )}
          </>
        }
      >
        {state.phase === "loading" ? (
          <p role="status">Loading report…</p>
        ) : state.phase === "failed" ? (
          <div className="github-issue-fields">
            <p role="alert" className="form-error">
              {state.error}
            </p>
            <Button onClick={() => setAttempt((value) => value + 1)}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="github-issue-fields">
            <Input
              label="Repository"
              placeholder="owner/repository"
              value={repository}
              autoFocus
              required
              maxLength={300}
              aria-invalid={refused || (touched && !parsed) || undefined}
              aria-describedby={
                refused || (touched && !parsed)
                  ? "github-issue-repository-error"
                  : undefined
              }
              onBlur={() => setTouched(true)}
              onValueChange={(value) => {
                setRepository(value);
                setTouched(false);
              }}
            />
            {refused || (touched && !parsed) ? (
              <p
                id="github-issue-repository-error"
                role="alert"
                className="form-error"
              >
                {refused ? privateIssueMessage : githubIssueRepositoryMessage}
              </p>
            ) : null}
            {needsCopy ? (
              <>
                <p>
                  This report is too long for a prefilled link. Copy it and
                  paste it into GitHub.
                </p>
                <div className="github-issue-copy">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(state.report.body)
                        .then(
                          () => setCopy("copied"),
                          () => setCopy("manual"),
                        );
                    }}
                  >
                    Copy full report
                  </Button>
                  {copy === "copied" ? (
                    <span role="status">Report copied.</span>
                  ) : null}
                </div>
                {copy === "manual" ? (
                  <>
                    <p role="alert">
                      Could not copy automatically. Select and copy the report
                      below.
                    </p>
                    <InputArea
                      label="Report Markdown"
                      value={state.report.body}
                      readOnly
                      rows={6}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                  </>
                ) : null}
                <details className="github-issue-preview">
                  <summary>Report preview</summary>
                  <ReviewMarkdown>{state.report.body}</ReviewMarkdown>
                </details>
              </>
            ) : (
              <div className="github-issue-preview">
                <ReviewMarkdown>{state.report.body}</ReviewMarkdown>
              </div>
            )}
          </div>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
