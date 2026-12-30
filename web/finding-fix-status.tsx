import { CheckIcon } from "./icons.tsx";
import { useState } from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { date, type FindingQueueDetail, type RequestFn } from "./model.ts";

type FixStatus = NonNullable<FindingQueueDetail["fixStatus"]>;

const labels: Record<FixStatus["state"], string> = {
  waiting_for_deploy: "Waiting for deploy",
  checking: "Checking the fix",
  passed: "Fixed",
  still_broken: "Still broken",
  check_failed: "Check did not finish",
};

function sentence(
  status: FixStatus,
  deploys: boolean,
  deployed: boolean,
  readOnly: boolean,
) {
  switch (status.state) {
    case "waiting_for_deploy":
      return deploys
        ? "Lux checks the fix after the next production deploy."
        : readOnly
          ? "No deploys are connected to this project."
          : "No deploys are connected to this project, so check it now.";
    case "checking":
      return "Lux is repeating the recorded steps.";
    case "passed":
      return deployed
        ? `Lux confirmed it after the ${date(status.checkedAt)} deploy.`
        : `Lux confirmed it on ${date(status.checkedAt)}.`;
    case "still_broken":
      return `The check on ${date(status.checkedAt)} found the bug again.`;
    case "check_failed":
      return "Lux could not finish the fix check. Nothing changed.";
  }
}

// One line under the finding title: the status, what it means, and at most
// the one action that moves it forward.
export function FindingFixStatus({
  findingId,
  status,
  deploys,
  deployed,
  merged,
  unavailable,
  request,
  refresh,
  readOnly,
}: {
  findingId: string;
  status: FixStatus;
  deploys: boolean;
  deployed: boolean;
  merged?: boolean;
  unavailable?: boolean;
  request: RequestFn;
  refresh: () => Promise<unknown>;
  /** The person's role may follow the check but not start or undo it. */
  readOnly: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (method: "POST" | "DELETE", path = "") => {
    setBusy(true);
    setError("");
    try {
      await request(
        `/api/findings/${findingId}/fix-request${path}`,
        method,
        {},
      );
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  };
  const tone =
    status.state === "passed"
      ? "success"
      : status.state === "still_broken"
        ? "danger"
        : "info";
  return (
    <section
      className="finding-fix-status"
      data-state={status.state}
      data-tone={tone}
      aria-label="Fix check"
    >
      <p>
        <strong role="status">
          {merged && status.state === "checking" ? (
            "Verification in progress"
          ) : merged && status.state === "passed" ? (
            <>
              <CheckIcon /> Fixed
            </>
          ) : unavailable && status.state === "waiting_for_deploy" ? (
            "Verification unavailable"
          ) : (
            labels[status.state]
          )}
        </strong>{" "}
        {unavailable && status.state === "waiting_for_deploy"
          ? readOnly
            ? "Someone with run access can start a check."
            : "Start a check to confirm the fix."
          : sentence(status, deploys, deployed, readOnly)}
      </p>
      <div className="finding-fix-status-actions">
        {readOnly &&
        !["checking", "passed"].includes(status.state) ? null : status.state ===
          "waiting_for_deploy" ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void send("DELETE")}
            >
              Undo
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={busy}
              onClick={() => void send("POST", "/check")}
            >
              Check now
            </Button>
          </>
        ) : status.state === "checking" ? (
          <LinkButton
            variant="secondary"
            size="sm"
            href={`#run/${status.runId}`}
          >
            Watch live
          </LinkButton>
        ) : status.state === "passed" ? (
          <LinkButton variant="ghost" size="sm" href={`#run/${status.runId}`}>
            View check
          </LinkButton>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            loading={busy}
            onClick={() => void send("POST", "/check")}
          >
            Check again
          </Button>
        )}
      </div>
      {status.state === "checking" ? (
        <span className="finding-fix-status-progress" aria-hidden />
      ) : null}
      {error ? (
        <p className="finding-fix-status-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
