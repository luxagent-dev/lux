import {
  approvalActions,
  type ApprovalAction,
  type ApprovalFact,
} from "./action-approval-policy.ts";
import { moneyText } from "./pricing.ts";

// Turns a saved request into what the approval page asks. Every saved fact
// appears once: in the question, as its subject, in the details, or as the
// reason. When Lux can read the account, its address replaces its ID, and what
// changes replaces the requested limits. No server imports.

export type ReviewedAccount = {
  email?: string;
  usedCents: number;
  // The limits in effect, and the most that the customer may set themselves.
  monthlyCents: number;
  allowedMonthlyCents: number;
  concurrentRuns: number;
  allowedConcurrentRuns: number;
};
export type ApprovalReview = {
  question: string;
  subject?: string;
  details: ApprovalFact[];
  // The agent's own words, so the page says who wrote them.
  reason?: string;
  spending?: { usedCents: number; limitCents: number };
};
type Scope = Record<string, string>;
type Allowance = {
  monthlyCents: number;
  concurrentRuns: number;
  applyToUserLimits: boolean;
};

// The requested limits as a request's scope keeps them.
export const requestedAllowance = {
  save: (input: Allowance): Scope => ({
    monthlyCents: String(input.monthlyCents),
    concurrentRuns: String(input.concurrentRuns),
    applyToUserLimits: String(input.applyToUserLimits),
  }),
  read: (scope: Scope): Allowance | undefined =>
    scope.monthlyCents && scope.concurrentRuns
      ? {
          monthlyCents: Number(scope.monthlyCents),
          concurrentRuns: Number(scope.concurrentRuns),
          applyToUserLimits: scope.applyToUserLimits === "true",
        }
      : undefined,
};

export const wholeMoney = (cents: number) =>
  moneyText(cents).replace(/\.00$/, "");
const runs = (count: number) => `${count} ${count === 1 ? "run" : "runs"}`;

// An account has two values for each limit: the most Lux allows, and the
// customer's own limit under it. Changing the first also moves the second when
// the request says so, or when it would end up above the first.
function limitChange(
  now: { allowed: number; own: number },
  next: number,
  applyToUserLimits: boolean,
) {
  const after = {
    allowed: next,
    own: applyToUserLimits ? next : Math.min(now.own, next),
  };
  const steps = [after.allowed - now.allowed, after.own - now.own];
  const raises = steps.some((step) => step > 0);
  const lowers = steps.some((step) => step < 0);
  return {
    now,
    after,
    changes: raises || lowers,
    // Only when both values move the same way can one word describe it.
    verb: raises === lowers ? undefined : raises ? "Raise" : "Lower",
    split: now.own !== now.allowed || after.own !== after.allowed,
  };
}

function allowanceReview(
  noun: "account" | "company",
  account: ReviewedAccount,
  requested: Allowance,
) {
  const month = {
    ...limitChange(
      { allowed: account.allowedMonthlyCents, own: account.monthlyCents },
      requested.monthlyCents,
      requested.applyToUserLimits,
    ),
    text: moneyText,
    target: `${wholeMoney(requested.monthlyCents)} a month`,
    label: "Spending each month",
    allowedLabel: "Most they can spend each month",
    ownLabel: "Their own monthly limit",
  };
  const atOnce = {
    ...limitChange(
      { allowed: account.allowedConcurrentRuns, own: account.concurrentRuns },
      requested.concurrentRuns,
      requested.applyToUserLimits,
    ),
    text: String,
    target: `${runs(requested.concurrentRuns)} at once`,
    label: "Runs at once",
    allowedLabel: "Most runs at once",
    ownLabel: "Their own limit for runs at once",
  };
  const both = [month, atOnce];
  const changed = both.filter(({ changes }) => changes);
  const only = changed.length === 1 ? changed[0]! : undefined;
  const asked = only?.verb ? only : undefined;
  // The question has the new amount and the spending line has the current one.
  const told = asked === month && !month.split ? month : undefined;
  return {
    question: asked
      ? `${asked.verb} this limit to ${asked.target}?`
      : `Change this ${noun}’s limits?`,
    details: (changed.length ? changed : both)
      .filter((limit) => limit !== told)
      .flatMap(({ now, after, text, split, ...labels }) => {
        const row = (label: string, key: "allowed" | "own") => ({
          label,
          value:
            now[key] === after[key]
              ? text(now[key])
              : `${text(now[key])} now, ${text(after[key])} after`,
        });
        return split
          ? [row(labels.allowedLabel, "allowed"), row(labels.ownLabel, "own")]
          : [row(labels.label, "own")];
      }),
    spending: month.changes
      ? { usedCents: account.usedCents, limitCents: account.monthlyCents }
      : undefined,
  };
}

export function reviewApproval(
  { action, facts }: { action: ApprovalAction; facts: ApprovalFact[] },
  scope: Scope,
  account?: ReviewedAccount,
): ApprovalReview {
  const policy: {
    title: string;
    question: string;
    subject?: readonly string[];
  } = approvalActions[action];
  const saved = new Map(facts.map(({ label, value }) => [label, value]));
  const take = (label: string) => {
    const value = saved.get(label);
    saved.delete(label);
    return value;
  };
  if (action === "issue.write") {
    return {
      question: saved.has("Link Linear issue")
        ? "Link a Linear issue"
        : saved.has("Create issue")
          ? "Create an issue"
          : policy.question,
      details: facts.map(({ label, value }) => ({
        label:
          label === "Create issue"
            ? "Issue body"
            : label === "Link Linear issue"
              ? "Linear issue ID"
              : label,
        value,
      })),
    };
  }
  const named = [...policy.question.matchAll(/\{([^}]+)\}/g)].map(
    (match) => match[1]!,
  );
  // An older request can lack a fact that the question names.
  const question = named.every((label) => saved.has(label))
    ? policy.question.replace(/\{([^}]+)\}/g, (_, label) => take(label)!)
    : `${policy.title}?`;
  const subjectLabel = policy.subject?.find((label) => saved.has(label));
  const subject = subjectLabel && take(subjectLabel);
  const reason = take("Reason");
  const review = {
    question,
    subject: (subjectLabel === "Account" && account?.email) || subject,
    details: [...saved].map(([label, value]) => ({ label, value })),
    reason,
  };
  const requested = requestedAllowance.read(scope);
  if (!account || !requested) return review;
  return {
    ...review,
    ...allowanceReview(
      action === "operator.workspace_allowance" ? "company" : "account",
      account,
      requested,
    ),
  };
}
