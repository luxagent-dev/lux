import { CheckIcon } from "./icons.tsx";
import { useState } from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { date, type FindingQueueDetail, type RequestFn } from "./model.ts";

type FixStatus = NonNullable<FindingQueueDetail["fixStatus"]>;

const labels: Record<FixStatus["state"], string> = {
  waiting_for_deploy: "Verification pending",
  checking: "Checking the fix",
  passed: "Fixed",
  still_broken: "Still broken",
  check_failed: "Check did not finish",
};

function sentence(
  status: FixStatus,
  wait: FindingQueueDetail["fixWait"],
  deployed: boolean,
) {
  switch (status.state) {
    case "waiting_for_deploy":
      return wait === "busy"
        ? "The fix was deployed. Another run is blocking the check."
        : wait === "deployment"
          ? "Lux needs a successful production deployment that includes this fix."
          : "Lux hasn’t started the fix check yet.";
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
  wait,
  deploys,
  unavailable,
  deployed,
  merged,
  request,
  refresh,
  readOnly,
}: {
  findingId: string;
  status: FixStatus;
  wait?: FindingQueueDetail["fixWait"];
  deploys?: boolean;
  unavailable?: boolean;
  deployed: boolean;
  merged?: boolean;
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
  const manual =
    status.state === "waiting_for_deploy" &&
    !wait &&
    (unavailable || deploys === false);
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
          ) : manual ? (
            unavailable ? (
              "Verification unavailable"
            ) : (
              "Manual check"
            )
          ) : status.state === "waiting_for_deploy" && wait === "busy" ? (
            "Agent busy"
          ) : status.state === "waiting_for_deploy" && wait === "deployment" ? (
            "Waiting for deployment"
          ) : (
            labels[status.state]
          )}
        </strong>{" "}
        {manual
          ? unavailable
            ? readOnly
              ? "Someone with run access can start a check."
              : "Start a check to confirm the fix."
            : readOnly
              ? "No deploys are connected to this project."
              : "No deploys are connected to this project, so check it now."
          : sentence(status, wait, deployed)}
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
            {wait !== "busy" && (
              <Button
                variant="secondary"
                size="sm"
                loading={busy}
                onClick={() => void send("POST", "/check")}
              >
                Check now
              </Button>
            )}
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
