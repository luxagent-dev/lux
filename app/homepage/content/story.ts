import type { IconName } from "../icons.tsx";
import type { Agent, EventKind, Finding, LogRow, Run } from "./types.ts";

/*
 * The one bug the page follows, from the scheduled run that finds it to the draft fix. The console
 * opens on it, and How it works, the walkthrough and the feature cards all read from here. To tell
 * the page with another bug, replace what is in this file and its diff in fixes.ts.
 */

export const storyAgent: Agent = {
  id: "shop",
  name: "Sundry shop",
  project: "Sundry shop",
  repo: "sundry/shop",
  branch: "main",
  route: [
    {
      part: "Payments",
      why: "A payment is sent again when the bank is slow.",
      read: "components/pay.tsx",
    },
    {
      part: "Cart",
      why: "The cart is saved in the browser and in the database.",
      read: "lib/cart.ts",
    },
    {
      part: "Refunds",
      why: "They use the same payment code.",
      read: "api/refunds.ts",
    },
  ],
  schedule: "Every day at 2:00 AM",
};

export const story: Finding = {
  id: "SUN-65",
  severity: "High",
  title: "A slow payment charges the customer twice",
  project: "Sundry shop",
  page: "components/pay.tsx",
  age: "9h",
  run: "R-51",
  status: "progress",
  impact:
    "When the bank is slow and the customer tries again, both payments go through.",
  rootCause:
    "The browser makes a new idempotency key on every attempt, so the provider cannot tell a retry from a second payment.",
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
    from: 19,
    lines: [
      "  async function pay() {",
      '    setState("sending")',
      "    try {",
      "      const key = crypto.randomUUID()",
      "      const payment = await postPayment({ checkoutId, key }, { timeout: 10_000 })",
      "      setState(payment.status)",
    ],
    marked: 22,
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
      { path: "components/pay.test.tsx", add: 13, del: 0, isNew: true },
    ],
    checks: [
      { text: "Charges after a retry", was: "2", now: "1" },
      { text: "New test", was: "failed", now: "passed" },
      { text: "npm run test", was: "", now: "passed" },
    ],
  },
};

export const storyRun: Run = {
  id: "R-51",
  project: story.project,
  agent: storyAgent.id,
  title: "Payments",
  kind: "scheduled",
  change:
    "The checkout sends a payment again when the bank is slow, so Lux started there.",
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

/** How it works, card 1: all that a person sets. */
export const setup = {
  title: storyAgent.name,
  rows: [
    { icon: "folder", name: "Repository", value: storyAgent.repo },
    { icon: "flow", name: "Branch", value: storyAgent.branch },
    { icon: "scheduled", name: "Schedule", value: storyAgent.schedule! },
    { icon: "card", name: "Cost limit", value: "$2.50 a run" },
  ] satisfies { icon: IconName; name: string; value: string }[],
};

/** Card 2: what was recorded on the way to the finding. */
export const session: { title: string; rows: LogRow[] } = {
  title: storyRun.tested,
  rows: [
    {
      time: "0:12",
      kind: "read",
      text: "Chooses payments: a slow bank means a second try",
    },
    ...story.log,
  ],
};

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
      text: "The 2:00 AM run starts, and Lux chooses payments",
      panel: {
        kind: "facts",
        rows: [
          { name: "Repository", value: storyAgent.repo },
          { name: "Branch", value: storyAgent.branch },
          { name: "Starts with", value: storyAgent.route[0]!.read },
          { name: "Why", value: storyAgent.route[0]!.why },
          { name: "Next", value: "Cart, then refunds" },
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
