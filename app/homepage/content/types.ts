import type { IconName } from "../icons.tsx";

/** A link inside the page. `view` also opens that place in the console demo, like "reviews" or "findings/SUN-66". */
export type LinkTo = { label: string; href: string; view?: string };

/** `label` names the section for screen readers. `rest` goes on in gray, which one section at most should do. */
/** A line break in the title shows on the page. */
export type Heading = {
  label: string;
  title: string;
  rest?: string;
  text?: string;
};

export type SectionId =
  | "product"
  | "how-it-works"
  | "replay"
  | "features"
  | "pricing";

/** The states a finding moves through, as in Lux. */
export type FindingStatus =
  | "triage"
  | "planned"
  | "progress"
  | "fixed"
  | "invalid"
  | "duplicate";
export type Severity = "Critical" | "High" | "Medium" | "Low";
/** Where the pull request of a draft fix stands. */
export type FixState = "draft" | "revising" | "ready" | "merged" | "closed";

/** What Lux records while it tests. Every kind can end up as a finding. */
export type EventKind = "click" | "request" | "measure";

export type LogRow = {
  time: string;
  kind: EventKind;
  text: string;
  result?: string;
  /** The row that shows the problem. */
  bad?: boolean;
  /** The finding this row became. */
  finding?: string;
};

/** A saved view of the page, drawn from a few simple parts. */
export type ShotBlock = {
  as: "head" | "row" | "field" | "button" | "note";
  text: string;
  value?: string;
  /** What was measured or noticed here. */
  mark?: string;
  look?: "small" | "faint" | "wrap";
};

export type Finding = {
  id: string;
  severity: Severity;
  title: string;
  project: string;
  page: string;
  age: string;
  run: string;
  status: FindingStatus;
  impact: string;
  /** The heart of it: what was expected, what happened. */
  versus: [expected: string, happened: string];
  expected: string;
  happened: string;
  steps: string[];
  suggestion: string;
  /** A second agent went through the steps and saw the same. */
  checked?: boolean;
  /** Why it is closed. */
  closed?: string;
  shot: {
    address: string;
    phone?: boolean;
    blocks: ShotBlock[];
    fixed: ShotBlock[];
  };
  log: LogRow[];
  /** Only for a bug that was found outside a pull request. */
  fix?: Fix;
};

export type Fix = {
  title: string;
  pr: string;
  state: FixState;
  /** What was really wrong, and what the fix does about it. */
  cause: string;
  /** Every file, with its line counts. The diffs themselves are in fixes.ts. */
  files: { path: string; add: number; del: number; isNew?: boolean }[];
  /** What was checked before the fix, and with it. */
  checks: { text: string; was: string; now: string }[];
};
/** A finding that has a draft fix. */
export type Fixed = Finding & { fix: Fix };

export type Run = {
  id: string;
  project: string;
  /** The pull request it tested, and the commit. */
  pr?: string;
  commit?: string;
  /** The agent it belongs to, when there is no pull request. */
  agent?: string;
  title: string;
  /** Where the pull request stands, or what else started the run. */
  kind: "open" | "merged" | "closed" | "scheduled" | "manual";
  /** The finding from an earlier commit that this run found fixed. */
  checks?: string;
  /** The part of the app it went through. */
  tested: string;
  actions: number;
  /** Time of day, for runs that are not from the last few hours. */
  at?: string;
  /** Why it did not finish. */
  stopped?: string;
  /** What the pull request changes, or what the agent was asked to test. */
  change: string;
  when: string;
  minutes: number;
  cost: string;
  tests?: { flow: string; works: boolean }[];
  notTested?: { flow: string; reason: string }[];
  findings: string[];
  timeline: LogRow[];
  /** Still going when the page opens. */
  live?: boolean;
  /** Only there once a visitor starts it. */
  starts?: boolean;
};

/** An assignment that runs again and again. */
export type Agent = {
  id: string;
  name: string;
  project: string;
  address: string;
  task: string;
  schedule?: string;
};

/** A card starts with its point. Under it is one small case from the workspace, and what follows from it. */
export type FeatureCell = {
  id: string;
  title: string;
  href: string;
  view?: string;
  end: { text: string; good?: boolean };
} & (
  | {
      kind: "rows";
      lead: string;
      rows: { name: string; value: string; bad?: boolean }[];
    }
  | { kind: "covered"; message: string; button: string }
  | { kind: "list"; items: { icon: IconName; text: string }[] }
);

export type ReplayStep = {
  /** Seconds from the start. */
  at: number;
  kind: EventKind;
  /** What changes on the screen, if anything. */
  does?:
    | "apply"
    | "pay"
    | "approve"
    | "return"
    | "result"
    | "again"
    | "expiry"
    | "send"
    | "measure"
    | "leave";
  text: string;
  /** What the same step says with the fix. */
  fixed?: string;
  /** What kind of event it is then, when that differs. */
  fixedKind?: EventKind;
  /** The step that shows the finding. */
  fails?: boolean;
};

export type ReplayRun = {
  id: string;
  /** The finding it shows. */
  finding: string;
  /** Its name in the list of three. */
  tab: string;
  title: string;
  device: "Laptop" | "Phone";
  steps: ReplayStep[];
  end: string;
  fixed: string;
};

/** An app Lux tests. */
export type Project = { name: string; repo: string };
