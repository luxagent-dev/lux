import type { ReactNode } from "react";
import type { ApprovalPageView } from "../../src/action-approvals.ts";
import { wholeMoney } from "../../src/approval-review.ts";
import { spendMeterFill } from "../../web/spend-meter.ts";
import { look } from "./account-look.ts";
import { Alert } from "./arc/alert.tsx";
import { Button } from "./arc/button.tsx";
import { FormField } from "./arc/form-field.tsx";
import { Icon } from "./icons.tsx";
import { LocalTime } from "./local-time.tsx";

const SPEND_COLORS: Record<string, string> = {
  high: "bg-danger",
  mid: "bg-warning",
  low: "bg-success",
};
const lowerFirst = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);
// A saved fact can hold a time, such as when a run started.
const isTime = (value: string) => /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value);

function Spending({
  usedCents,
  limitCents,
}: {
  usedCents: number;
  limitCents: number;
}) {
  const { percent, level } = spendMeterFill(usedCents, limitCents);
  return (
    <div className="mt-4">
      <p className={look.fact}>
        {wholeMoney(usedCents)} of {wholeMoney(limitCents)} spent this month
      </p>
      <div
        className="mt-3 h-1 overflow-hidden rounded-[0.25rem] bg-line"
        aria-hidden="true"
      >
        <div
          className={`h-full ${SPEND_COLORS[level]}`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

// Keep the complete destination visible, including the link sent to Linear.
function IssueBody({ value }: { value: string }) {
  const body =
    /^(Severity: [a-z]+)\n\n\[View finding in Lux\]\((https?:\/\/[^\s]+)\)$/.exec(
      value,
    );
  if (!body) return <span className="whitespace-pre-wrap">{value}</span>;
  return (
    <>
      {body[1]}
      <br />
      <a className="underline" target="_blank" rel="noreferrer" href={body[2]}>
        {body[2]}
      </a>
    </>
  );
}

/** What the agent asks for, and the two answers. */
function Request({
  approval: { id, action, accessName, durations, covers, expiresAt, review },
  csrf,
  blocked,
}: {
  approval: ApprovalPageView;
  csrf: string;
  /** Why the signed-in person can't approve this. */
  blocked?: string;
}) {
  return (
    <>
      {review.subject ? (
        <p data-subject="" className={look.subject}>
          {review.subject}
        </p>
      ) : null}
      {review.details.length ? (
        <dl className="mt-4 grid gap-2">
          {review.details.map(({ label, value }) => (
            <div
              key={label}
              className={`grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4 ${look.fact}`}
            >
              <dt>{label}</dt>
              <dd className="text-[#ededeb] [overflow-wrap:anywhere]">
                {action === "issue.write" && label === "Issue body" ? (
                  <IssueBody value={value} />
                ) : isTime(value) ? (
                  <LocalTime value={value} />
                ) : (
                  value
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {review.spending ? <Spending {...review.spending} /> : null}
      {/* The agent wrote the reason, so it stands in quotes under its name. */}
      <p className={`${look.note} [overflow-wrap:anywhere]`}>
        {review.reason
          ? `${accessName}’s reason: “${review.reason}”`
          : `Requested by ${accessName}`}
      </p>
      <form action="/approve/decision" method="post" className="mt-8">
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="csrf" value={csrf} />
        {blocked ? (
          <Alert
            tone="danger"
            className={`mb-6 ${look.error}`}
            title={blocked}
          />
        ) : durations.length > 1 && covers ? (
          <FormField
            id="approval-duration"
            label={`Allow ${accessName} to ${lowerFirst(covers)}`}
            className="mb-6"
            labelClassName={`${look.label} [overflow-wrap:anywhere]`}
          >
            <div className="relative">
              <select
                id="approval-duration"
                name="duration"
                defaultValue="once"
                className={look.choice}
              >
                {durations.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <Icon
                name="open"
                className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-[#a4a4a2]"
              />
            </div>
          </FormField>
        ) : (
          <input type="hidden" name="duration" value="once" />
        )}
        <div className="grid gap-3">
          {blocked ? null : (
            <Button
              type="submit"
              name="decision"
              value="approve"
              className={look.strong}
            >
              {action === "issue.write" ? "Approve once" : "Approve"}
            </Button>
          )}
          <Button
            type="submit"
            name="decision"
            value="deny"
            className={look.quiet}
          >
            Deny
          </Button>
        </div>
      </form>
      <p className={look.note}>
        Expires at <LocalTime value={expiresAt} />
      </p>
    </>
  );
}

/** The question, or once there is nothing left to answer, what to do next. */
export function approvalTitle({ state, grant, review }: ApprovalPageView) {
  if (grant) return grant.live ? "Approved" : "This approval ended";
  return {
    pending: review.question,
    approved: "Approved",
    used: "Approval used",
    denied: "Denied",
    expired: "This request expired",
  }[state];
}

function next({
  state,
  accessName,
  covers,
  expiresAt,
  grant,
}: ApprovalPageView): ReactNode {
  if (grant?.live)
    return (
      <>
        {accessName} can {covers ? lowerFirst(covers) : "do this"} until{" "}
        {grant.expiresAt ? (
          <LocalTime value={grant.expiresAt} />
        ) : (
          "you turn it off in Agent access"
        )}
        . It continues by itself if it’s waiting.
      </>
    );
  if (grant) return `${accessName} has to ask again.`;
  if (state === "approved")
    return (
      <>
        {accessName} continues by itself if it’s waiting. If it doesn’t, ask it
        to continue before <LocalTime value={expiresAt} />.
      </>
    );
  if (state === "used") return `${accessName} has to ask again to repeat this.`;
  if (state === "denied")
    return `${accessName} can’t do this. You can close this page.`;
  return `Ask ${accessName} to try again.`;
}

function Outcome({ approval }: { approval: ApprovalPageView }) {
  const { question, subject } = approval.review;
  return (
    <div role="status">
      <p data-subject="" className={look.subject}>
        {question.replace(/\?$/, "")}
      </p>
      {subject ? (
        <p className={`${look.fact} [overflow-wrap:anywhere]`}>{subject}</p>
      ) : null}
      <p className={`${look.note} [overflow-wrap:anywhere]`}>
        {next(approval)}
      </p>
    </div>
  );
}

/** Everything under the heading. */
export function Approval(props: {
  approval: ApprovalPageView;
  csrf: string;
  blocked?: string;
}) {
  return props.approval.state === "pending" ? (
    <Request {...props} />
  ) : (
    <Outcome approval={props.approval} />
  );
}
