"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./evidence.module.css";

type Outcome = "bug" | "fixed" | "clean";
type Commit = { state: "testing" | "stopped" | "tested" | "skipped" };
type Comment = { outcome: Outcome; commit: number };

const TEST_MS = 4400;
const CELLS = 24;
const SHAS = ["3f9a1c2", "b81d07e", "60c4e9a", "d2751fb", "97ae30c", "4c1be86"];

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
    <div ref={root} className={styles.push}>
      <div className={styles.pushCommits}>
        <ol>
          {names.map((name, index) => {
            const commit = commits[index];
            return (
              <li
                key={name}
                data-state={commit?.state ?? "waiting"}
                // Phones show the last three commits.
                data-extra={
                  index < commits.length - 3 ||
                  index >= Math.max(commits.length, 3) ||
                  undefined
                }
              >
                {commit && (
                  <>
                    <p>
                      <strong>{name}</strong> <code>{SHAS[index]}</code>
                    </p>
                    <p className={styles.quiet}>{says(commit.state, index)}</p>
                    {commit.state === "testing" && (
                      <span className={styles.pushProgress} aria-hidden="true">
                        {Array.from({ length: CELLS }, (_, cell) => (
                          <i
                            key={cell}
                            style={{
                              animationDelay: `${(cell / CELLS) * TEST_MS}ms`,
                            }}
                          />
                        ))}
                      </span>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ol>
        <div className={styles.pushAction}>
          {/* design-system: native button: public pages use the homepage's own action style. */}
          <button type="button" onClick={push}>
            {full ? "Start again" : "Push a commit"}
          </button>
          <span className={styles.quiet}>
            {used} of {limit} checks used today
          </span>
        </div>
      </div>
      <div className={styles.pushComment} aria-live="polite">
        <p className={styles.pushAuthor}>
          <img src="/logo.png" alt="" width={16} height={16} />
          {comment
            ? `Lux results for commit ${SHAS[comment.commit]}`
            : "Lux comments here when a test finishes"}
        </p>
        {comment && (
          <div key={comment.commit} className={styles.pushBody}>
            {comments[comment.outcome]}
          </div>
        )}
      </div>
    </div>
  );
}
