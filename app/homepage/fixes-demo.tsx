"use client";

import { useEffect, useState, type ComponentType } from "react";
import { VIEW_EVENT } from "./action-link.tsx";
import { FixPane } from "./console-review.tsx";
import {
  Counts,
  FixMark,
  fixName,
  sum,
  type ConsoleState,
} from "./console-parts.tsx";
import { consoleDemo, findings } from "./content/demo.ts";
import type { Fixed, FixState } from "./content/types.ts";
import { Icon } from "./icons.tsx";

/*
 * The Reviews page of the dashboard: the queue of fixes, and the open one beside it. The one that is
 * ready to merge comes first and is open.
 */

const FIXES = findings
  .filter((f): f is Fixed => Boolean(f.fix))
  .sort(
    (a, b) => Number(b.fix.state === "ready") - Number(a.fix.state === "ready"),
  );

export function FixesDemo() {
  const [id, setId] = useState(FIXES[0]!.id);
  const [states, setStates] = useState<Record<string, FixState>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [Diffs, setDiffs] = useState<ComponentType<{ finding: Fixed }>>();

  // the code needs a wide screen, so a phone starts with what the fix does
  const [start, setStart] = useState<"Files changed" | "Conversation">(
    "Files changed",
  );
  useEffect(() => {
    if (!window.matchMedia("(min-width: 1024px)").matches)
      setStart("Conversation");
  }, []);

  // the full diffs are heavy, so they come after the rest
  useEffect(() => {
    let closed = false;
    void import("./console-diff.tsx").then((m) => {
      if (!closed) setDiffs(() => m.Diffs);
    });
    return () => {
      closed = true;
    };
  }, []);

  const list = FIXES.map((f) => ({
    ...f,
    fix: { ...f.fix, state: states[f.id] ?? f.fix.state },
  }));
  const open = list.find((f) => f.id === id)!;
  const app = {
    Diffs,
    projects: consoleDemo.projects,
    notes,
    // a finding is in the console further up
    go: (place) => {
      window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: place }));
      document.getElementById("console")?.scrollIntoView({ block: "center" });
    },
    decide: (fid, state, note) => {
      setStates((all) => ({ ...all, [fid]: state }));
      if (note) setNotes((all) => ({ ...all, [fid]: note }));
    },
  } satisfies Partial<ConsoleState> as Partial<ConsoleState> as ConsoleState;

  return (
    <div className="fixes console-large relative isolate font-ui text-[max(0.9375rem,13px)] lg:grid lg:h-[34.5rem] lg:grid-cols-[minmax(22.5em,2fr)_minmax(0,3fr)]">
      <div className="flex min-h-0 flex-col border-line max-lg:border-b lg:border-r">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4 lg:px-6">
          <h3 className="font-ui font-medium text-[#ededeb]">Reviews</h3>
          <span className="tabular-nums text-[#858585]">{list.length}</span>
        </div>
        <ul className="console-main min-h-0 flex-1 lg:overflow-y-auto">
          {list.map((f) => {
            const on = f.id === id;
            return (
              <li key={f.id}>
                <button
                  type="button"
                  aria-current={on ? "true" : undefined}
                  onClick={() => setId(f.id)}
                  className={`grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-b border-white/[0.05] px-4 py-3 text-left transition-colors duration-100 focus-visible:-outline-offset-2 lg:px-6 ${on ? "bg-white/[0.07]" : "hover:bg-white/[0.035]"}`}
                >
                  <span
                    className={`leading-5 ${on ? "text-white" : "text-[#ededeb]"}`}
                  >
                    {f.title}
                  </span>
                  <span className="flex h-5 items-center justify-end gap-[0.375rem] text-[max(0.75rem,12px)] text-[#a4a4a2]">
                    <FixMark state={f.fix.state} />
                    {fixName(f.fix.state)}
                  </span>
                  <span className="col-span-2 leading-5 text-[#a4a4a2]">
                    {f.fix.title}
                  </span>
                  <span className="truncate text-[max(0.75rem,12px)] leading-4 text-[#858585]">
                    {f.fix.pr} · {f.fix.files.length} files{" "}
                    <Counts {...sum(f)} quiet />
                  </span>
                  <span className="flex items-center justify-end gap-[0.25rem] text-[max(0.75rem,12px)] leading-4 text-success">
                    <Icon
                      name="check"
                      className="size-[0.875rem]"
                      stroke={2.2}
                    />
                    Checks passed
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="console-main min-h-0 min-w-0 lg:overflow-y-auto">
        <FixPane
          key={`${id} ${start}`}
          finding={open}
          app={app}
          start={start}
        />
      </div>
    </div>
  );
}
