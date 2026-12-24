import type { IconName } from "../icons.tsx";

/** A link inside the page. `view` also opens that place in the console demo, like "fixes" or "inbox/SUN-66". */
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

/** A finding and its fix are one thing with one status. Approving it once leads to done. */
export type FindingStatus =
  | "open"
  | "merging"
  | "revising"
  | "done"
  | "dismissed";
export type Tag = "Bug" | "UI" | "UX";

/** What Lux records while it tests. Every kind can end up as a finding. */
export type EventKind = "click" | "request" | "measure" | "thought";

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
  tag: Tag;
  severity: "Critical" | "High" | "Medium" | "Low";
  title: string;
  project: string;
  page: string;
  /** The kind of check that caught it. */
  by: EventKind;
  age: string;
  file: string;
  line: number;
  run: string;
  status: FindingStatus;
  impact: string;
  /** The heart of it: what was expected, what happened. */
  versus: [expected: string, happened: string];
  expected: string;
  happened: string;
  steps: string[];
  /** Why the project's own tests did not catch it. */
  missed: string;
  /** The line behind it. */
  code: string;
  shot: {
    address: string;
    phone?: boolean;
    blocks: ShotBlock[];
    fixed: ShotBlock[];
  };
  log: LogRow[];
  confirmed: string;
  fix: {
    title: string;
    pr: string;
    /** What was really wrong, and what the fix does about it. */
    cause: string;
    /** Every file, with its line counts. The diffs themselves are in fixes.ts. */
    files: { path: string; add: number; del: number; isNew?: boolean }[];
    /** The recorded steps, repeated: what they gave before the fix, and with it. */
    checks: { kind: EventKind; text: string; was: string; now: string }[];
    /** What else was run with the fix in place. */
    also: { flows: string[]; rules: string[]; tests: string };
  };
};

export type Run = {
  id: string;
  project: string;
  pr: string;
  title: string;
  /** Where the pull request stands, or what else started the run. */
  kind: "open" | "merged" | "closed" | "scheduled";
  /** The finding whose fix this run checked. */
  checks?: string;
  /** The flow it went through. */
  tested: string;
  actions: number;
  /** Time of day, for runs that are not from the last few hours. */
  at?: string;
  /** Why it did not finish. */
  stopped?: string;
  branch: string;
  author: string;
  /** What the pull request changes, in a sentence. */
  change: string;
  when: string;
  minutes: number;
  cost: string;
  limit: string;
  /** Flows run, requests checked, screens measured. */
  covered: [flows: number, requests: number, screens: number];
  /** The AI testers Lux made for this change. None when there is nothing to look at. */
  people: {
    name: string;
    device: "Laptop" | "Phone";
    who: string;
    does: string;
  }[];
  findings: string[];
  timeline: LogRow[];
  /** Still going when the page opens. */
  live?: boolean;
  /** Only there once a visitor starts it. */
  starts?: boolean;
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
  | { kind: "people"; run: string }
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
  /** What the same step says with the draft fix. */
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
  tag: Tag;
  title: string;
  /** The AI tester who goes through it. */
  as: string;
  device: "Laptop" | "Phone";
  line: string;
  steps: ReplayStep[];
  end: string;
  fixed: string;
};

/** A path through the app that Lux checks again and again. */
export type Flow = {
  id: string;
  name: string;
  project: string;
  steps: string[];
  /** Earlier results, oldest first: p for passed, f for failed. The current one is worked out. */
  history: string;
  /** Findings that break it, and the step where that shows. */
  breaks: string[];
  failsAt?: number;
  /** Runs that covered it, newest first. */
  runs: string[];
  tests: { file: string; pr: string }[];
};

/** An app Lux reviews. */
export type Project = { name: string; repo: string };
