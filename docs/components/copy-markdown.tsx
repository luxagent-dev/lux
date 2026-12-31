"use client";

// Adapted from Arc's free Copy Button, https://uiarc.dev/r/copy-button.json.
// Copyright (c) 2026 Elia Kuratli. MIT license in web/arc/LICENSE.
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { copyToClipboard } from "./copy.tsx";

const labels = {
  idle: "Copy as Markdown",
  copied: "Copied",
  error: "Couldn’t copy",
} as const;

type CopyState = keyof typeof labels;

const ease = [0.22, 1, 0.36, 1] as const;
const quick = { duration: 0.08, ease };
const instant = { duration: 0 };
const settle = { type: "spring", visualDuration: 0.16, bounce: 0 } as const;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => reducedMotion().matches;
const serverMotionPreference = () => false;

function watchMotionPreference(change: () => void) {
  const preference = reducedMotion();
  preference.addEventListener("change", change);
  return () => preference.removeEventListener("change", change);
}

function CopyGlyph({ state, pulse }: { state: CopyState; pulse: number }) {
  const reduced = useSyncExternalStore(
    watchMotionPreference,
    prefersReducedMotion,
    serverMotionPreference,
  );
  const scale = state === "copied" ? 0.8 : 0.85;

  return (
    <span
      aria-hidden="true"
      className="grid size-3.5 shrink-0 place-items-center"
    >
      <AnimatePresence initial={false}>
        <motion.span
          key={`${state}-${pulse}`}
          className="col-start-1 row-start-1"
          initial={reduced ? false : { opacity: 0, scale }}
          animate={{ opacity: 1, scale: 1 }}
          exit={
            reduced
              ? { opacity: 0, transition: instant }
              : { opacity: 0, scale, transition: quick }
          }
          transition={reduced ? instant : { ...settle, opacity: quick }}
        >
          <svg
            className="size-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={state === "idle" ? 1.75 : 2}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {state === "copied" ? (
              <motion.path
                className="text-success"
                d="M5.5 12.5l4 4 9-9"
                initial={reduced ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={
                  reduced
                    ? instant
                    : { duration: 0.15, ease: [0.16, 1, 0.3, 1], delay: 0.03 }
                }
              />
            ) : state === "error" ? (
              <>
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7.5v5m0 3.7h.01" />
              </>
            ) : (
              <>
                <rect x="9" y="9" width="12" height="12" rx="2.5" />
                <path d="M5 15c-1.1 0-2-.9-2-2V5c0-1.1.9-2 2-2h8c1.1 0 2 .9 2 2" />
              </>
            )}
          </svg>
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

const pages = new Map<string, string | Promise<string>>();

function markdown(from: string) {
  const cached = pages.get(from);
  if (cached !== undefined) return cached;
  const request = fetch(from)
    .then((response) => {
      if (!response.ok)
        throw new Error(`Markdown request returned ${response.status}`);
      return response.text();
    })
    .then((text) => {
      pages.set(from, text);
      return text;
    });
  pages.set(from, request);
  // A failed preload is silent. A click still receives the rejection.
  void request.catch(() => pages.delete(from));
  return request;
}

export function CopyMarkdown({ from }: { from: string }) {
  const [{ state, pulse }, setFeedback] = useState<{
    state: CopyState;
    pulse: number;
  }>({ state: "idle", pulse: 0 });
  const pending = useRef(false);

  useEffect(() => {
    if (!matchMedia("(any-pointer: coarse)").matches) return;
    const preload = () => void markdown(from);
    if ("requestIdleCallback" in window) {
      const idle = requestIdleCallback(preload);
      return () => cancelIdleCallback(idle);
    }
    const timer = setTimeout(preload, 500);
    return () => clearTimeout(timer);
  }, [from]);

  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setFeedback({ state: "idle", pulse }), 1800);
    return () => clearTimeout(timer);
  }, [state, pulse]);

  async function copy() {
    if (pending.current) return;
    pending.current = true;
    let next: CopyState = "copied";
    try {
      const text = markdown(from);
      if (typeof text === "string" && navigator.clipboard?.writeText)
        await navigator.clipboard.writeText(text);
      else await copyToClipboard(() => Promise.resolve(text));
    } catch {
      next = "error";
    } finally {
      pending.current = false;
    }
    setFeedback(({ pulse }) => ({ state: next, pulse: pulse + 1 }));
  }

  return (
    <>
      <button
        type="button"
        aria-label={labels.idle}
        data-copy-state={state}
        onPointerEnter={() => void markdown(from)}
        onFocus={() => void markdown(from)}
        onClick={() => void copy()}
        className="flex min-h-7 cursor-pointer items-center gap-1.5 px-2 text-[max(0.75rem,12px)] font-normal text-nav transition-colors duration-200 hover:text-ink max-xl:min-h-11"
      >
        <CopyGlyph state={state} pulse={pulse} />
        {/* Arc stacks the labels in one cell to reserve the widest state. */}
        <span
          aria-hidden="true"
          className="grid justify-items-start whitespace-nowrap"
        >
          {Object.entries(labels).map(([name, label]) => (
            <span
              key={name}
              data-visible={state === name}
              className="col-start-1 row-start-1 opacity-0 transition-opacity duration-150 data-[visible=true]:opacity-100"
            >
              {label}
            </span>
          ))}
        </span>
      </button>
      <span role="status" className="sr-only">
        {state !== "idle" && <span key={pulse}>{labels[state]}</span>}
      </span>
    </>
  );
}
