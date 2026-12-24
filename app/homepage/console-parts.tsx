import type { ComponentType, ReactNode } from "react";
import type {
  Finding,
  FindingStatus,
  LogRow,
  Project,
  Run,
  Tag,
} from "./content/types.ts";
import { KINDS, TAG_ICON } from "./events.ts";
import { Icon, type IconName } from "./icons.tsx";
import { TagMark } from "./ui.tsx";

/** Where the console is: "inbox", "inbox/SUN-66", "fixes", "fixes/SUN-66", "runs", "runs/R-48", "flows/cart", "settings/usage". */
export type Place = string;
export type Go = (place: Place) => void;

export type ConsoleState = {
  /** The full diff of a fix, once it has arrived. */
  Diffs?: ComponentType<{ finding: Finding }>;
  findings: Finding[];
  runs: Run[];
  go: Go;
  back: () => void;
  /** The one decision: approve and merge. The rest follows by itself. */
  merge: (id: string) => void;
  /** Sends the fix back to Lux with a note. */
  revise: (id: string, note: string) => void;
  dismiss: (id: string) => void;
  notes: Record<string, string>;
  /** Fixes merged here, newest first, and whether the run after the merge is through. */
  rechecks: { id: string; done: boolean }[];
  /** True while the run is still going. */
  running: (run: Run) => boolean;
  projects: Project[];
  workspace: string;
  rename: (name: string) => void;
  /** What was just decided or saved, for a few seconds. */
  notice: ReactNode;
  say: (text: string) => void;
  /** The default limits for a run. */
  values: Record<string, number>;
  setValue: (id: string, value: number) => void;
};

export const STATUS: Record<FindingStatus, string> = {
  open: "To review",
  merging: "Merging",
  revising: "Lux is revising",
  done: "Merged",
  dismissed: "Dismissed",
};
/** Still on someone's desk: yours, or Lux's. */
export const pending = (s: FindingStatus) =>
  s === "open" || s === "merging" || s === "revising";

/** An open ring, a turning ring, a half ring, a filled check, a crossed ring. */
export function StatusMark({ status }: { status: FindingStatus }) {
  if (status === "merging")
    return (
      <span
        className="spin size-[0.9375rem] shrink-0 rounded-full border-[0.125rem] border-[#2c2c2c] border-t-merged"
        aria-hidden="true"
      />
    );
  const color =
    status === "done"
      ? "text-success"
      : status === "dismissed"
        ? "text-[#6f6f6f]"
        : "text-[#a4a4a2]";
  return (
    <svg
      viewBox="0 0 14 14"
      className={`size-[0.9375rem] shrink-0 ${color}`}
      aria-hidden="true"
    >
      {status === "done" ? (
        <>
          <circle cx="7" cy="7" r="7" fill="currentColor" />
          <path
            d="M4 7.2 6.2 9.3 10 5"
            fill="none"
            stroke="#0a0a0a"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <circle
            cx="7"
            cy="7"
            r="6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          {status === "revising" && (
            <path d="M7 3.5a3.5 3.5 0 0 1 0 7Z" fill="currentColor" />
          )}
          {status === "dismissed" && (
            <path
              d="M4.5 7h5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          )}
        </>
      )}
    </svg>
  );
}

type PullState = "open" | "merged" | "closed" | "draft";
/** Shapes and colors as on GitHub. */
const PULL: Record<PullState, { icon: IconName; name: string; color: string }> =
  {
    open: { icon: "pull", name: "Open pull request", color: "text-success" },
    merged: {
      icon: "merged",
      name: "Merged pull request",
      color: "text-merged",
    },
    closed: {
      icon: "closed",
      name: "Closed pull request",
      color: "text-danger",
    },
    draft: {
      icon: "draft",
      name: "Draft pull request",
      color: "text-[#9a9a9a]",
    },
  };

export function PullMark({ state }: { state: PullState }) {
  const { icon, name, color } = PULL[state];
  return (
    <span className={`flex shrink-0 ${color}`}>
      <Icon name={icon} className="size-[1.0625rem]" />
      <span className="sr-only">{name}</span>
    </span>
  );
}

/** What started the run: a pull request, in its own state, or the clock. A ring as long as it is running. */
export function RunMark({ run, running }: { run: Run; running: boolean }) {
  if (running)
    return (
      <span className="flex shrink-0 text-[#c4c4c2]">
        <svg
          viewBox="0 0 16 16"
          className="size-[1.0625rem] -rotate-90"
          fill="none"
          strokeWidth="2"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" stroke="#2c2c2c" />
          <circle
            cx="8"
            cy="8"
            r="6"
            stroke="currentColor"
            strokeLinecap="round"
            pathLength="100"
            className="run-ring"
            style={{
              animationDuration: run.live ? "14s" : run.checks ? "9s" : "4s",
            }}
          />
        </svg>
        <span className="sr-only">Running</span>
      </span>
    );
  if (run.kind !== "scheduled") return <PullMark state={run.kind} />;
  return (
    <span className="flex shrink-0 text-[#9a9a9a]">
      <Icon name="scheduled" className="size-[1.0625rem]" />
      <span className="sr-only">Scheduled run</span>
    </span>
  );
}

const TAG_ORDER: Tag[] = ["Bug", "UI", "UX"];

/** What a run found, by label: its icon and a count for each. */
export function Tally({ tags }: { tags: Tag[] }) {
  return (
    <span className="inline-flex gap-[0.8em]">
      {TAG_ORDER.map((t) => ({ t, n: tags.filter((x) => x === t).length })).map(
        ({ t, n }) =>
          n > 0 && (
            <span
              key={t}
              className="inline-flex items-center gap-[0.35em] tabular-nums text-[#a8a8a6]"
            >
              <Icon name={TAG_ICON[t]} className="size-[1.1em]" />
              {n}
              <span className="sr-only">{t}</span>
            </span>
          ),
      )}
    </span>
  );
}

/** What came of a run, in plain words. */
export function outcome(run: Run, findings: Finding[], running: boolean) {
  const title = (id: string) => findings.find((f) => f.id === id)?.title;
  if (running) return { text: "Running", more: 0, loud: false };
  if (run.stopped) return { text: "Did not finish", more: 0, loud: true };
  if (run.checks)
    return {
      text: `Fix check for “${title(run.checks)}”`,
      more: 0,
      loud: false,
    };
  if (!run.findings.length)
    return { text: "No findings", more: 0, loud: false };
  return {
    text: title(run.findings[0]!) ?? "",
    more: run.findings.length - 1,
    loud: true,
  };
}

export function Author({ name }: { name: string }) {
  const initials =
    name === "Lux"
      ? "Lx"
      : name
          .split(" ")
          .map((w) => w[0])
          .join("");
  return (
    <span className="inline-flex size-[1.7em] shrink-0 items-center justify-center rounded-full bg-[#262626] text-[max(0.6875rem,11px)] font-medium text-[#c8c8c6]">
      <span aria-hidden="true">{initials}</span>
      <span className="sr-only">by {name}</span>
    </span>
  );
}

/*
 * One grid for every list, so the columns line up from group to group: mark, number, title,
 * three facts, age. It is sized in em, because the text stops shrinking before the page does.
 */
const row =
  "grid w-full cursor-pointer items-center gap-x-[0.75em] border-b border-white/[0.045] px-4 text-left transition-colors duration-100 hover:bg-white/[0.045] focus-visible:-outline-offset-2 active:bg-white/[0.07] max-lg:grid-cols-[1rem_minmax(0,1fr)_auto] max-lg:py-[0.6875rem] lg:h-[2.5rem] lg:whitespace-nowrap";
const cols = "lg:grid-cols-[1.35em_3.9em_minmax(0,1fr)_4em_9em_5.2em_2.4em]";
const colsRun =
  "lg:grid-cols-[1.35em_2.7em_8.6em_minmax(0,1fr)_3.6em_5.3em] min-[73.75rem]:grid-cols-[1.35em_2.7em_8.6em_minmax(0,1fr)_3.6em_5.4em_5.3em]";
const small = "text-[#858585]";
const wide = `max-lg:hidden ${small}`;
const under = `max-lg:col-start-2 max-lg:row-start-2 ${small}`;
const age = `text-right tabular-nums ${small}`;

export const caughtBy = (f: Finding) =>
  f.by === "thought"
    ? "An AI tester"
    : f.by === "request"
      ? "Request check"
      : "UI measurement";

/** The fix's own pull request follows the decision on it. */
const FIX_STATE: Record<FindingStatus, PullState> = {
  open: "open",
  merging: "open",
  revising: "draft",
  done: "merged",
  dismissed: "closed",
};

export function FixMark({ status }: { status: FindingStatus }) {
  if (status !== "merging") return <PullMark state={FIX_STATE[status]} />;
  return (
    <span className="flex shrink-0">
      <span
        className="spin size-[1rem] rounded-full border-[0.125rem] border-[#2c2c2c] border-t-merged"
        aria-hidden="true"
      />
      <span className="sr-only">Merging</span>
    </span>
  );
}

/** All the lines a fix adds and removes. */
export const sum = (f: Finding) =>
  f.fix.files.reduce(
    (all, x) => ({ add: all.add + x.add, del: all.del + x.del }),
    { add: 0, del: 0 },
  );

/** Lines added and removed. Quiet in a list, in color where the code itself is shown. */
export function Counts({
  add,
  del,
  quiet,
}: {
  add: number;
  del: number;
  quiet?: boolean;
}) {
  return (
    <span className="whitespace-nowrap tabular-nums">
      <span className={quiet ? "" : "text-success"}>+{add}</span>
      {del > 0 && <span className={quiet ? "" : "text-danger"}> −{del}</span>}
    </span>
  );
}

/** One line of a diff: removed is red, added is green, and the sign says it too. */
export const DIFF_LOOK = {
  "-": "bg-danger/[0.1] text-[#e3b6b8]",
  "+": "bg-success/[0.12] text-[#c9e6cf]",
  " ": "text-[#8f8f8d]",
};

export function FixRow({ finding: f, go }: { finding: Finding; go: Go }) {
  const steps = f.fix.checks.length;
  const files = f.fix.files.length;
  return (
    <button
      type="button"
      data-row={f.id}
      onClick={() => go(`fixes/${f.id}`)}
      className={`${row} ${cols}`}
    >
      <FixMark status={f.status} />
      <span className={`tabular-nums ${wide}`}>{f.fix.pr}</span>
      <span className="font-medium text-[#f2f2f0]">{f.fix.title}</span>
      <TagMark tag={f.tag} />
      <span className={under}>
        <span className="lg:hidden">{f.fix.pr} · </span>
        {files} {files === 1 ? "file" : "files"} <Counts {...sum(f)} quiet />
      </span>
      <span className={wide}>
        {f.status === "open"
          ? `${steps}/${steps} pass`
          : f.status === "revising"
            ? "Revising"
            : STATUS[f.status]}
      </span>
      <span className={`max-lg:col-start-3 max-lg:row-start-2 ${age}`}>
        {f.age}
      </span>
    </button>
  );
}

export function RunRow({
  run: r,
  findings,
  running,
  time,
  go,
}: {
  run: Run;
  findings: Finding[];
  running: boolean;
  time: string;
  go: Go;
}) {
  const { text, more, loud } = outcome(r, findings, running);
  return (
    <button
      type="button"
      data-row={r.id}
      onClick={() => go(`runs/${r.id}`)}
      className={`${row} ${colsRun}`}
    >
      <RunMark run={r} running={running} />
      <span className={`tabular-nums ${wide}`}>{r.pr}</span>
      <span className="font-medium text-[#f2f2f0]">{r.tested}</span>
      <span
        className={`max-lg:col-start-2 max-lg:col-end-4 max-lg:row-start-2 lg:truncate ${loud ? "text-[#e6e6e4]" : "text-[#858585]"}`}
      >
        {r.stopped && (
          <Icon
            name="alert"
            className="mr-[0.4em] inline size-[1.1em] align-[-0.15em] text-warning"
          />
        )}
        {text}
        {more > 0 && <span className="text-[#858585]"> · {more} more</span>}
      </span>
      <span className={`text-right tabular-nums ${wide}`}>
        {running ? "" : `${r.minutes} min`}
      </span>
      <span className={`text-right tabular-nums max-[1179px]:hidden ${small}`}>
        {running ? "" : `${r.actions} actions`}
      </span>
      <span className={`max-lg:col-start-3 max-lg:row-start-1 ${age}`}>
        {time}
      </span>
    </button>
  );
}

/** A group of rows with its name and count. With `onToggle` it can be folded away. */
export function Group({
  title,
  count,
  open = true,
  onToggle,
  children,
}: {
  title: string;
  count?: number;
  open?: boolean;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const name = (
    <>
      <span className="text-[#9a9a98]">{title}</span>
      {count !== undefined && (
        <span className="tabular-nums text-[#767676]">{count}</span>
      )}
    </>
  );
  return (
    <section>
      <h4 className="flex h-[2.25rem] items-center border-b border-white/[0.045] px-4 pt-1 font-ui font-normal max-lg:h-10">
        {onToggle ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="-ml-1 flex cursor-pointer items-center gap-2 rounded-[0.25rem] px-1 transition-opacity hover:opacity-80"
          >
            {name}
            <Icon
              name="open"
              className={`size-[0.875rem] text-[#858585] transition-transform ${open ? "" : "-rotate-90"}`}
            />
          </button>
        ) : (
          <span className="flex items-center gap-2">{name}</span>
        )}
      </h4>
      {open && children}
    </section>
  );
}

export function Button({
  children,
  strong,
  submit,
  disabled,
  onClick,
}: {
  children: ReactNode;
  strong?: boolean;
  submit?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type={submit ? "submit" : "button"}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-[2.125rem] cursor-pointer items-center justify-center whitespace-nowrap rounded-[0.5rem] border px-3 font-medium transition active:scale-[0.98] disabled:cursor-default disabled:opacity-50 max-lg:h-10 ${
        strong
          ? "border-transparent bg-cream text-[#141414] hover:bg-white"
          : "border-white/[0.1] bg-white/[0.04] text-[#e0e0de] hover:border-white/[0.22] hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

/** Recorded events, one per line. A row that became a finding opens it. */
export function Log({
  rows,
  go,
  findings = [],
}: {
  rows: LogRow[];
  go?: Go;
  findings?: Finding[];
}) {
  return (
    <ul className="border-y border-white/[0.06]">
      {rows.map((r, i) => {
        const found = findings.find((f) => f.id === r.finding);
        const hot = r.bad || found;
        const inner = (
          <>
            <span className={`tabular-nums ${small}`}>{r.time}</span>
            <span
              className={`flex items-center gap-2 ${r.bad ? "text-danger" : hot ? "text-[#dcdcda]" : "text-[#9a9a9a]"}`}
            >
              <Icon name={KINDS[r.kind].icon} className="size-4 shrink-0" />
              <span className="max-lg:sr-only">{KINDS[r.kind].name}</span>
            </span>
            <span
              className={`leading-[1.45] ${hot ? "font-medium text-[#f0f0ee]" : "text-[#bcbcba]"}`}
            >
              {r.text}
            </span>
            {found ? (
              <span className="flex items-center gap-2 whitespace-nowrap">
                <TagMark tag={found.tag} />
                <Icon name="chevron" className="size-4 text-[#858585]" />
              </span>
            ) : (
              <span
                className={`whitespace-nowrap ${r.bad ? "text-danger" : small}`}
              >
                {r.result}
              </span>
            )}
          </>
        );
        const look = `grid w-full grid-cols-[2.4em_1.25rem_minmax(0,1fr)_auto] items-center gap-x-3 py-[0.5625rem] text-left lg:grid-cols-[2.4em_6.5em_minmax(0,1fr)_auto] ${i ? "border-t border-white/[0.05]" : ""}`;
        return (
          <li key={i}>
            {found && go ? (
              <button
                type="button"
                data-row={found.id}
                onClick={() => go(`inbox/${found.id}`)}
                className={`${look} cursor-pointer transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 active:bg-white/[0.06]`}
              >
                {inner}
              </button>
            ) : (
              <div className={look}>{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
