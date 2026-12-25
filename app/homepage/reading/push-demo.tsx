"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../console-parts.tsx";
import { Icon } from "../icons.tsx";
import { LogoMark } from "../ui.tsx";

type Outcome = "bug" | "fixed" | "clean";
type Commit = { state: "testing" | "stopped" | "tested" | "skipped" };
type Comment = { outcome: Outcome; commit: number };

const TEST_MS = 4400;
const SHAS = ["3f9a1c2", "b81d07e", "60c4e9a", "d2751fb", "97ae30c", "4c1be86"];

/** A ring for each commit: it fills during the test, then says how the test ended. */
function CommitMark({ state, bug }: { state?: Commit["state"]; bug: boolean }) {
  if (state === "tested")
    return (
      <Icon
        name={bug ? "bug" : "check"}
        className={`size-4 ${bug ? "text-danger" : "text-success"}`}
        stroke={bug ? 1.5 : 2.2}
      />
    );
  const off = state === "stopped" || state === "skipped";
  return (
    <svg
      viewBox="0 0 16 16"
      className={`size-4 -rotate-90 ${state ? "text-[#858585]" : "text-white/20"}`}
      fill="none"
      strokeWidth="1.5"
      stroke="currentColor"
    >
      <circle cx="8" cy="8" r="6" opacity={state === "testing" ? 0.4 : 1} />
      {off && <path d="M8 5.5v5" strokeLinecap="round" />}
      {state === "testing" && (
        <circle
          cx="8"
          cy="8"
          r="6"
          pathLength="100"
          strokeLinecap="round"
          className="run-ring text-white"
          style={{ animationDuration: `${TEST_MS}ms` }}
        />
      )}
    </svg>
  );
}

// Plays the rules in src/preview-checks.ts with made-up commits: a newer commit
// stops the older test, one comment is kept up to date, and a pull request gets
// a fixed number of checks. A stopped test still uses one of them.
export function PushDemo({
  commits: names,
  limit,
  comments,
}: {
  commits: string[];
  limit: number;
  comments: Record<Outcome, ReactNode>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [comment, setComment] = useState<Comment>();
  const latest = commits.at(-1);
  const used = commits.filter(({ state }) => state !== "skipped").length;
  const full = commits.length === names.length;

  // The first commit is pushed when the demo comes into view.
  useEffect(() => {
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) return;
        seen.disconnect();
        setCommits((now) => (now.length ? now : [{ state: "testing" }]));
      },
      { threshold: 0.5 },
    );
    seen.observe(root.current!);
    return () => seen.disconnect();
  }, []);

  useEffect(() => {
    if (latest?.state !== "testing") return;
    const at = commits.length - 1;
    const timer = setTimeout(() => {
      setCommits((now) =>
        now.map((item, index) => (index === at ? { state: "tested" } : item)),
      );
      // The first commit has the bug. The second one fixes it.
      setComment((last) => ({
        outcome: at === 0 ? "bug" : last?.outcome === "bug" ? "fixed" : "clean",
        commit: at,
      }));
    }, TEST_MS);
    return () => clearTimeout(timer);
  }, [latest, commits.length]);

  function push() {
    if (full) {
      setComment(undefined);
      setCommits([{ state: "testing" }]);
      return;
    }
    setCommits([
      ...commits.map((item) =>
        item.state === "testing" ? { state: "stopped" as const } : item,
      ),
      { state: used < limit ? "testing" : "skipped" },
    ]);
  }

  const says = (state: Commit["state"], index: number) =>
    ({
      testing: "Testing",
      stopped: "Stopped. A newer commit replaced it.",
      // The first commit is the one with the bug.
      tested: index === 0 ? "Tested. Found a bug." : "Tested. No new bugs.",
      skipped: `Skipped. This pull request used its ${limit} checks for today.`,
    })[state];

  return (
    <div
      ref={root}
      className="mt-6 grid overflow-hidden rounded-[1.25rem] border border-line-strong bg-card font-ui text-[max(0.9375rem,13px)] leading-6 text-[#a4a4a2] md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]"
    >
      <div className="flex flex-col p-5 sm:p-6">
        {/* Every commit keeps its place, so nothing moves. */}
        <ol className="grow">
          {names.map((name, index) => {
            const commit = commits[index];
            // Phones show the last three commits.
            const extra =
              index < commits.length - 3 ||
              index >= Math.max(commits.length, 3);
            return (
              <li
                key={name}
                className={`grid min-h-[4.75rem] grid-cols-[1.5rem_minmax(0,1fr)] border-t border-white/[0.05] py-3 first:border-t-0 md:min-h-[4.25rem] ${extra ? "max-md:hidden" : ""}`}
              >
                <span className="flex h-6 items-center" aria-hidden="true">
                  <CommitMark state={commit?.state} bug={index === 0} />
                </span>
                {commit && (
                  <div>
                    <p className="flex justify-between gap-4">
                      <span
                        className={`font-medium ${commit.state === "testing" || commit.state === "tested" ? "text-[#ededeb]" : ""}`}
                      >
                        {name}
                      </span>{" "}
                      <code className="font-mono text-[max(0.8125rem,12px)] text-[#858585]">
                        {SHAS[index]}
                      </code>
                    </p>
                    <p>{says(commit.state, index)}</p>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button strong onClick={push}>
            {full ? "Start again" : "Push a commit"}
          </Button>
          <span className="tabular-nums">
            {used} of {limit} checks used today
          </span>
        </div>
      </div>
      <div
        className="border-t border-line p-5 sm:p-6 max-md:min-h-[27rem] md:border-l md:border-t-0"
        aria-live="polite"
      >
        <p className="flex items-center gap-2">
          <LogoMark size={22} />
          {comment
            ? `Lux results for commit ${SHAS[comment.commit]}`
            : "Lux comments here when a test finishes"}
        </p>
        {comment && (
          <div key={comment.commit} className="mt-4 [&_h3]:mt-0 [&_h3]:mb-3">
            {comments[comment.outcome]}
          </div>
        )}
      </div>
    </div>
  );
}
