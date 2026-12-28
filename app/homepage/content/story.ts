import type { IconName } from "../icons.tsx";
import type { Agent, EventKind, Finding, Run } from "./types.ts";

/*
 * The one bug the page follows, from the scheduled run that finds it to the draft fix. The console
 * opens on it, and How it works, the walkthrough and the feature cards all read from here. To tell
 * the page with another bug, replace what is in this file and its diff in fixes.ts.
 */

export const storyAgent: Agent = {
  id: "payments",
  name: "Payments",
  project: "Sundry shop",
  repo: "sundry/shop",
  branch: "main",
  task: "Look for ways a customer can be charged twice, or pay the wrong amount.",
  schedule: "Every day at 2:00 AM",
};

export const story: Finding = {
  id: "SUN-65",
  severity: "High",
  title: "Retrying after a timeout charges twice",
  project: "Sundry shop",
  page: "components/pay.tsx",
  age: "9h",
  run: "R-51",
  status: "progress",
  impact:
    "When the bank is slow and the customer tries again, the first payment and the second go through.",
  versus: ["1 charge", "2 charges"],
  expected: "A retry finds the payment that is under way.",
  happened: "The retry was sent as a new payment.",
  suggestion:
    "Keep one open payment for each checkout on the server, so a retry finds it.",
  checked: true,
  steps: [
    "Pay with a bank that takes 12 seconds to answer.",
    "Wait for the page to give up after 10.",
    "Choose Try again, then count the charges.",
  ],
  code: {
    path: "components/pay.tsx",
    from: 34,
    lines: [
      "async function pay() {",
      '  setState("sending")',
      "  try {",
      "    const key = crypto.randomUUID()",
      "    const payment = await postPayment({ checkoutId, key }, { timeout: 10_000 })",
      "    setState(payment.status)",
    ],
    marked: 37,
    mark: "New key on every try",
  },
  log: [
    {
      time: "0:48",
      kind: "read",
      text: "Follows a payment from pay.tsx to the bank",
      result: "4 files",
    },
    {
      time: "1:52",
      kind: "read",
      text: "A retry gets a new key, so the bank sees a new payment",
    },
    {
      time: "2:31",
      kind: "test",
      text: "Pays, waits 10 seconds, and tries again",
    },
    {
      time: "2:44",
      kind: "test",
      text: "One checkout, and two charges of $64",
      result: "Failed",
      bad: true,
    },
  ],
  fix: {
    title: "Keep one open payment for each checkout",
    pr: "#135",
    state: "draft",
    cause:
      "The browser makes a new idempotency key on every attempt, so the provider cannot tell a retry from a second payment. The key now belongs to the payment on the server, and the database allows one open payment for each checkout. A declined payment closes it, so another card still works.",
    files: [
      { path: "components/pay.tsx", add: 1, del: 2 },
      { path: "api/payments.ts", add: 3, del: 2 },
      { path: "lib/payments.ts", add: 7, del: 3 },
      {
        path: "migrations/0042_one_open_payment.sql",
        add: 4,
        del: 0,
        isNew: true,
      },
      { path: "scripts/lux-regression.mts", add: 14, del: 0, isNew: true },
    ],
    checks: [
      { text: "Charges after a retry", was: "2", now: "1" },
      { text: "Regression check", was: "failed", now: "passed" },
      { text: "npm run test", was: "", now: "passed" },
    ],
  },
};

export const storyRun: Run = {
  id: "R-51",
  project: story.project,
  agent: storyAgent.id,
  title: storyAgent.name,
  kind: "scheduled",
  change: storyAgent.task,
  when: "9h",
  tested: "Payments",
  actions: 88,
  minutes: 14,
  cost: "$1.12",
  at: "2:00",
  findings: [story.id],
  timeline: [
    {
      time: "0:48",
      kind: "read",
      text: "Follows a payment from pay.tsx to the bank",
      result: "4 files",
    },
    {
      time: "2:44",
      kind: "test",
      text: "One checkout, and two charges of $64",
      finding: story.id,
    },
    {
      time: "7:20",
      kind: "test",
      text: "Another card works after a decline",
      result: "Passed",
    },
    {
      time: "9:11",
      kind: "test",
      text: "The total is the same in the cart and at the bank",
      result: "Passed",
    },
  ],
};

const lookFor = "Double charges and wrong amounts";

/** How it works, card 1: what Lux is told before the first run. */
export const setup = {
  title: "New investigation",
  rows: [
    { icon: "folder", name: "Repository", value: storyAgent.repo },
    { icon: "flow", name: "Branch", value: storyAgent.branch },
    { icon: "search", name: "Look for", value: lookFor },
    { icon: "scheduled", name: "Schedule", value: storyAgent.schedule! },
  ] satisfies { icon: IconName; name: string; value: string }[],
};

/** Card 2: what was recorded on the way to the finding. */
export const session = { title: storyRun.tested, rows: story.log };

/** Card 3: the same steps, with the draft fix and without it. */
export const proof = {
  title: story.fix!.title,
  note: `Draft pull request ${story.fix!.pr}`,
  toggle: "With the fix",
  steps: [
    {
      kind: "test",
      text: "Pay with a slow bank",
      was: "times out",
      now: "times out",
    },
    {
      kind: "test",
      text: "Try again",
      was: "new payment",
      now: "same payment",
    },
    {
      kind: "test",
      text: "Count the charges",
      was: "2",
      now: "1",
    },
  ] as { kind: EventKind; text: string; was: string; now: string }[],
};

export type WalkPanel =
  | { kind: "facts"; rows: { name: string; value: string }[] }
  | { kind: "code" }
  | {
      kind: "test";
      rows: { text: string; result: string; bad?: boolean }[];
      end: string;
    }
  | { kind: "report" }
  | { kind: "diff"; path: string; lines: number }
  | { kind: "checks" };

/** The walkthrough. Each step shows what Lux has at that point. */
export const walkthrough: {
  steps: {
    icon: IconName;
    name: string;
    text: string;
    /** The step that shows the bug. */
    fails?: boolean;
    panel: WalkPanel;
  }[];
  review: { label: string; href: string; view: string };
} = {
  steps: [
    {
      icon: "scheduled",
      name: "Schedule",
      text: "The 2:00 AM run starts",
      panel: {
        kind: "facts",
        rows: [
          { name: "Repository", value: storyAgent.repo },
          { name: "Branch", value: storyAgent.branch },
          { name: "Look for", value: lookFor },
        ],
      },
    },
    {
      icon: "show",
      name: "Code",
      text: "Reads how a payment is sent, and sent again",
      panel: { kind: "code" },
    },
    {
      icon: "terminal",
      name: "Test",
      text: "Tries a slow bank, and the card is charged twice",
      fails: true,
      panel: {
        kind: "test",
        rows: [
          { text: "Pay $64", result: "No answer after 10 s" },
          { text: "Try again", result: "Paid" },
          {
            text: "Charges for this checkout",
            result: "2, expected 1",
            bad: true,
          },
        ],
        end: "The test fails",
      },
    },
    {
      icon: "bug",
      name: "Finding",
      text: "Reports the bug, its cause, and the evidence",
      panel: { kind: "report" },
    },
    {
      icon: "draft",
      name: "Draft fix",
      text: "Moves the key to the server",
      // the first lines of the diff, up to the last change
      panel: { kind: "diff", path: "api/payments.ts", lines: 9 },
    },
    {
      icon: "check",
      name: "Check",
      text: "Runs the same test on the fix",
      panel: { kind: "checks" },
    },
  ],
  review: {
    label: "Review the fix",
    href: "#console",
    view: `reviews/${story.id}`,
  },
};
