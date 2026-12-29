"use client";
import { Button } from "@cloudflare/kumo/components/button";
import { Radio } from "@cloudflare/kumo/components/radio";
import type {
  ApprovalFact,
  ApprovalState,
} from "../src/action-approval-policy.ts";

export type ActionApprovalProps = {
  id: string;
  title: string;
  issue?: boolean;
  accessName: string;
  facts: ApprovalFact[];
  state: ApprovalState;
  durations: { value: string; label: string }[];
  covers: string | null;
  csrf: string;
  // Set when the signed-in person cannot approve, with the reason.
  blocked?: string;
};

function outcome(state: ApprovalState, accessName: string) {
  if (state === "approved")
    return `Approved. Go back to ${accessName} and ask it to continue.`;
  if (state === "used") return `${accessName} completed this action.`;
  if (state === "denied") return `Denied. ${accessName} can't do this.`;
  if (state === "expired")
    return `This request expired. Ask ${accessName} to try again.`;
  return "";
}

export function ActionApproval({
  id,
  title,
  issue,
  accessName,
  facts,
  state,
  durations,
  covers,
  csrf,
  blocked,
}: ActionApprovalProps) {
  const heading =
    issue && facts.some((fact) => fact.label === "Link Linear issue")
      ? "Link a Linear issue"
      : issue && facts.some((fact) => fact.label === "Create issue")
        ? "Create an issue"
        : title;
  return (
    <main className="consent-screen" data-issue-approval={issue || undefined}>
      <section className="consent-panel" aria-labelledby="approval-title">
        <header className="approval-header">
          <h1 id="approval-title">{heading}</h1>
          <p>Requested by {accessName}</p>
        </header>
        {facts.length ? (
          <dl className="approval-facts">
            {facts.map((fact) => (
              <div key={fact.label}>
                <dt>
                  {issue && fact.label === "Create issue"
                    ? "Issue body"
                    : issue && fact.label === "Link Linear issue"
                      ? "Linear issue ID"
                      : fact.label}
                </dt>
                <dd>
                  {issue && fact.label === "Create issue" ? (
                    <IssueBody value={fact.value} />
                  ) : (
                    fact.value
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {state === "pending" ? (
          <form action="/approve/decision" method="post">
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="csrf" value={csrf} />
            {blocked ? (
              <p role="alert" className="approval-blocked">
                {blocked}
              </p>
            ) : durations.length > 1 ? (
              <div className="approval-duration">
                <Radio.Group
                  legend="Allow"
                  name="duration"
                  defaultValue="once"
                  description={
                    covers
                      ? `A longer approval lets ${accessName} ${covers.charAt(0).toLowerCase()}${covers.slice(1)}.`
                      : undefined
                  }
                >
                  {durations.map((duration) => (
                    <Radio.Item
                      key={duration.value}
                      label={duration.label}
                      value={duration.value}
                    />
                  ))}
                </Radio.Group>
              </div>
            ) : (
              <input type="hidden" name="duration" value="once" />
            )}
            <div className="consent-actions">
              {blocked ? null : (
                <Button
                  className="consent-allow"
                  type="submit"
                  name="decision"
                  value="approve"
                >
                  {issue ? "Approve once" : "Approve"}
                </Button>
              )}
              <Button
                className="consent-cancel"
                type="submit"
                name="decision"
                value="deny"
                variant="ghost"
              >
                Deny
              </Button>
            </div>
          </form>
        ) : (
          <p role="status" className="approval-outcome">
            {outcome(state, accessName)}
          </p>
        )}
      </section>
    </main>
  );
}

// Keep the complete destination visible, including the link sent to Linear.
function IssueBody({ value }: { value: string }) {
  const body =
    /^(Severity: [a-z]+)\n\n\[View finding in Lux\]\((https?:\/\/[^\s]+)\)$/.exec(
      value,
    );
  if (!body) return <>{value}</>;
  return (
    <>
      {body[1]}
      <br />
      <a target="_blank" rel="noreferrer" href={body[2]}>
        {body[2]}
      </a>
    </>
  );
}

export function MissingApproval() {
  return (
    <main className="consent-screen">
      <section className="consent-panel" aria-labelledby="approval-title">
        <header className="approval-header">
          <h1 id="approval-title">Request not found</h1>
          <p>Check that you are signed in to the account the agent uses.</p>
        </header>
      </section>
    </main>
  );
}
