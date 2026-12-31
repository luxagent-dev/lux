// Shared by the server, the approval page and settings. No server imports.

export const approvalDurations = ["once", "hour", "day", "always"] as const;
export type ApprovalDuration = (typeof approvalDurations)[number];
export const durationLabels: Record<ApprovalDuration, string> = {
  once: "Only this time",
  hour: "For 1 hour",
  day: "For 24 hours",
  always: "Until I turn it off",
};
export const durationMilliseconds: Record<ApprovalDuration, number | null> = {
  once: 0,
  hour: 3600000,
  day: 86400000,
  always: null,
};

// Each sensitive action an agent can ask for. Actions that change who can
// reach the account or what it can spend are approved one at a time.
//
// The approval page asks the question, which can name a saved fact in braces,
// and shows the first subject it finds under it. Text that an agent writes,
// such as a token's name or a reason, must stay out of the question.
export const approvalActions = {
  "issue.write": {
    title: "Create or link one issue",
    question: "Create or link one issue",
    durations: ["once"],
  },
  "team.invite": {
    title: "Invite someone to a finding queue",
    question: "Invite {Email}?",
    durations: ["once", "hour", "day", "always"],
  },
  "team.accept": {
    title: "Join a finding queue",
    question: "Join this finding queue?",
    durations: ["once"],
  },
  "token.create": {
    title: "Create an API token",
    question: "Create an API token?",
    durations: ["once"],
  },
  "token.revoke": {
    title: "Revoke an API token",
    question: "Revoke this API token?",
    subject: ["Token"],
    durations: ["once"],
  },
  "connection.revoke": {
    title: "Disconnect an agent application",
    question: "Disconnect this application?",
    subject: ["Application"],
    durations: ["once"],
  },
  "webhook.test": {
    title: "Send a test notification",
    question: "Send a test notification?",
    subject: ["Destination"],
    durations: ["once", "hour", "day", "always"],
    perHour: 5,
  },
  "alert.recipient": {
    title: "Email bugs to another person",
    question: "Email bugs to {Email}?",
    durations: ["once"],
  },
  "deployment.rule": {
    title: "Run an agent after GitHub deployments",
    question: "Run this agent after GitHub deployments?",
    subject: ["Agent"],
    durations: ["once", "hour", "day"],
  },
  "github.disconnect": {
    title: "Disconnect GitHub",
    question: "Disconnect GitHub?",
    subject: ["GitHub account"],
    durations: ["once"],
  },
  "linear.disconnect": {
    title: "Disconnect Linear",
    question: "Disconnect Linear?",
    durations: ["once"],
  },
  "support.access": {
    title: "Let Lux support read a run",
    question: "Let Lux support read this run?",
    subject: ["App"],
    durations: ["once"],
  },
  "operator.allowance": {
    title: "Change an account's run allowance",
    question: "Change this account’s limits?",
    subject: ["Account"],
    durations: ["once"],
  },
  "operator.limits": {
    title: "Change the limits that all accounts share",
    question: "Change the limits that all accounts share?",
    durations: ["once"],
  },
  "operator.workspace_allowance": {
    title: "Change a company's run allowance",
    question: "Change this company’s limits?",
    subject: ["Company"],
    durations: ["once"],
  },
  "operator.workspace_sso": {
    title: "Connect a company's sign-in",
    question: "Connect this company’s sign-in?",
    subject: ["Company"],
    durations: ["once"],
  },
  "operator.workspace_sso_recover": {
    title: "Stop requiring a company's sign-in",
    question: "Stop requiring this company’s sign-in?",
    subject: ["Company"],
    durations: ["once"],
  },
  "operator.workspace_billing": {
    title: "Change a company's billing customer",
    question: "Change this company’s billing customer?",
    subject: ["Company"],
    durations: ["once"],
  },
  "operator.cost": {
    title: "Record a provider bill for an account",
    question: "Record this provider bill?",
    subject: ["Account"],
    durations: ["once"],
  },
  "operator.role": {
    title: "Change who can use Lux admin",
    question: "Change this person’s Lux role to {New role}?",
    subject: ["Email", "Account"],
    durations: ["once"],
  },
  "operator.remove": {
    title: "Remove someone from Lux admin",
    question: "Remove this person from Lux admin?",
    subject: ["Email", "Account"],
    durations: ["once"],
  },
} as const satisfies Record<
  string,
  {
    title: string;
    question: string;
    subject?: readonly string[];
    durations: readonly ApprovalDuration[];
    perHour?: number;
  }
>;
export type ApprovalAction = keyof typeof approvalActions;
export function isApprovalAction(value: string): value is ApprovalAction {
  return Object.hasOwn(approvalActions, value);
}

export type ApprovalFact = { label: string; value: string };
export type ApprovalState =
  | "pending"
  | "expired"
  | "approved"
  | "used"
  | "denied";

// Stored facts decide the state; pending and expired depend on the clock.
export function approvalState(
  row: {
    decision: "approved" | "denied" | null;
    expires_at: Date | string;
    used_at: Date | string | null;
  },
  now = Date.now(),
): ApprovalState {
  if (row.used_at) return "used";
  if (row.decision === "denied") return "denied";
  if (new Date(row.expires_at).getTime() <= now) return "expired";
  return row.decision === "approved" ? "approved" : "pending";
}

// What a standing approval lets the agent keep doing, from its saved scope.
export function grantSummary(
  action: ApprovalAction,
  scope: Record<string, string>,
) {
  if (action === "team.invite")
    return `Invite people at @${scope.domain} as ${scope.role === "admin" ? "admins" : "members"}`;
  if (action === "webhook.test")
    return scope.kind
      ? `Send test notifications to ${scope.kind}`
      : "Send test notifications";
  if (action === "deployment.rule") return "Turn on deployment runs";
  return approvalActions[action].title;
}
