"use client";

import * as ToggleGroup from "@radix-ui/react-toggle-group";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { findings, replayDemo, runs as tests } from "./content/demo.ts";
import type {
  EventKind,
  Finding,
  ReplayRun,
  ReplayStep,
} from "./content/types.ts";
import { ActionLink } from "./action-link.tsx";
import { KINDS } from "./events.ts";
import { Icon } from "./icons.tsx";
import { useGlide, useOnScreen, useReducedMotion } from "./motion.tsx";
import { SeverityMark } from "./console-parts.tsx";

const {
  length: LENGTH,
  code: CODE,
  price: PRICE,
  discount: DISCOUNT,
  runs,
  item,
  modes,
  bank,
  slow,
  german,
} = replayDemo;

/** How long before a step the cursor sets off, and how long after a failure the first play stops. */
const LEAD = 0.7;
const LINGER = 0.5;

const time = (run: ReplayRun, does: ReplayStep["does"]) =>
  run.steps.find((s) => s.does === does)?.at ?? Infinity;
const failure = (run: ReplayRun) => run.steps.findIndex((s) => s.fails);
const failsAt = (run: ReplayRun) => run.steps[failure(run)]!.at + LINGER;

/** What has been typed so far, for something that is complete at `done`. */
const typedBy = (text: string, done: number, t: number) =>
  text.slice(
    0,
    Math.max(0, Math.ceil((t - done + 0.2 + text.length * 0.1) / 0.1)),
  );

type Panel = { title: string; text: string; action?: string };

/** Everything on screen follows from the time and the fix, so scrubbing backwards just works. */
function screenAt(run: ReplayRun, t: number, fixed: boolean) {
  const past = (does: ReplayStep["does"], after = 0) =>
    t >= time(run, does) + after;
  // only the first replay enters the code, in the others it is already there
  const enters = time(run, "apply") < Infinity;
  const back = past("return");
  /** Checkout came back from the bank without the code. */
  const lost = back && !fixed;
  const applied = (!enters || past("apply")) && !lost;
  const off = applied ? DISCOUNT : 0;
  const total = PRICE - off;
  const atBank = enters && past("pay", 0.45) && !back;
  const error = past("send") && !(fixed && past("leave"));
  return {
    scene:
      run.device === "Phone"
        ? "german"
        : atBank
          ? "bank"
          : past("result")
            ? "result"
            : "checkout",
    typed: lost
      ? ""
      : enters
        ? typedBy(CODE, time(run, "apply") - 0.4, t)
        : CODE,
    applied,
    lost,
    off,
    total,
    button:
      back && fixed
        ? `Paid $${total}`
        : back
          ? `Pay $${total}`
          : past("pay")
            ? "Paying"
            : `Pay $${total}`,
    panel: (past("again")
      ? fixed
        ? slow.paid
        : slow.again
      : fixed
        ? slow.after
        : slow.before) as Panel,
    /** The German checkout, on a phone. */
    expiry:
      fixed && past("leave")
        ? german.next
        : typedBy(german.old, time(run, "expiry"), t),
    error,
    covered: error && !fixed,
    measured: past("measure") && error ? (fixed ? "In view" : "Covered") : null,
    left: !fixed && past("leave"),
  };
}

type Spot =
  | "start"
  | "apply"
  | "pay"
  | "approve"
  | "expiry"
  | "send"
  | "leave"
  | "again";
/**
 * Where the pointer rests on each control, and where its name tag hangs from there. Chosen so that
 * neither ever lies on an amount, a label, or the text that shows the problem.
 */
const REST: Record<
  Spot,
  { at: (r: DOMRect) => [x: number, y: number]; tag: string }
> = {
  // beside the text it starts next to; small phones have no room for the name there
  start: {
    at: (r) => [r.left - 24, r.top + 2],
    tag: "max-sm:hidden right-[1.375rem] top-0",
  },
  apply: {
    at: (r) => [r.left + 3, r.top + r.height * 0.62],
    tag: "right-[1.375rem] top-1",
  },
  pay: {
    at: (r) => [r.right - 34, r.top + r.height * 0.35],
    tag: "right-0 top-[1.375rem]",
  },
  approve: {
    at: (r) => [r.right - 10, r.top + r.height * 0.4],
    tag: "right-0 top-[1.375rem]",
  },
  expiry: {
    at: (r) => [r.right - 32, r.top + r.height * 0.25],
    tag: "right-[1.375rem] top-1",
  },
  leave: {
    at: (r) => [r.right - 32, r.top + r.height * 0.25],
    tag: "right-[1.375rem] top-1",
  },
  send: {
    at: (r) => [r.left + 14, r.top + r.height * 0.4],
    tag: "left-0 top-[1.375rem]",
  },
  again: {
    at: (r) => [r.right - 13, r.top + r.height * 0.4],
    tag: "left-0 top-[1.375rem]",
  },
};

const ADDRESS: Record<string, string> = {
  checkout: "/checkout",
  bank: "Your bank",
  result: "/checkout/result",
  german: "/de/checkout",
};

/** Something that takes the whole page: the bank's question, or the answer to a payment. */
function Scene({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#111] px-6 text-center">
      {children}
    </div>
  );
}

export function ReplayPlayer() {
  const reduced = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const modeTabs = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(box, 0.35);

  const [id, setId] = useState(runs[0]!.id);
  const [fixed, setFixed] = useState(false);
  const run = runs.find((r) => r.id === id) as ReplayRun;
  const finding = findings.find((f) => f.id === run.finding) as Finding;
  const pull = tests.find((r) => r.id === finding.run)?.pr;
  const failed = fixed ? -1 : failure(run);

  const [t, setT] = useState(() => failsAt(runs[0]!));
  const [playing, setPlaying] = useState(false);
  /** Before the first play has reached the failure, the player drives itself. After that it is the visitor's. */
  const [mine, setMine] = useState(false);
  const started = useRef(false);

  useGlide(tabs, id);
  useGlide(modeTabs, fixed ? "after" : "before");

  // It is swapped in below the screen: go back to the start, then play once when it comes into view.
  useEffect(() => {
    if (reduced || started.current) return;
    const frame = requestAnimationFrame(() => {
      // A visitor may have chosen a step since this frame was scheduled.
      if (started.current) return;
      setT(0);
      if (onScreen) {
        started.current = true;
        setPlaying(true);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [reduced, onScreen]);

  useEffect(() => {
    if (!playing || !onScreen) return;
    const end = mine ? LENGTH : failsAt(run);
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const passed = (now - last) / 1000;
      last = now;
      setT((v) => Math.min(end, v + passed));
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, onScreen, mine, run]);

  const end = mine ? LENGTH : failsAt(run);
  const moving = playing && t < end;

  const take = (next: number, play = false) => {
    started.current = true;
    setMine(true);
    setT(Math.min(LENGTH, Math.max(0, next)));
    setPlaying(play);
  };

  const now = screenAt(run, t, fixed);
  const step = run.steps.findLastIndex((s) => t >= s.at);
  const kindOf = (s: ReplayStep): EventKind => (fixed && s.fixedKind) || s.kind;
  // the cursor only moves for steps that touch the page, and waits on the button of the screen it is on
  const touches = run.steps.filter((s) => s.does && s.kind === "click");
  const reached = (touches.findLast((s) => t >= s.at - LEAD)?.does ??
    "start") as Spot;
  const target: Spot =
    now.scene === "bank"
      ? "approve"
      : now.scene === "result"
        ? "again"
        : reached === "approve"
          ? "pay"
          : reached;
  const clicked =
    step >= 0 &&
    kindOf(run.steps[step]!) === "click" &&
    t - run.steps[step]!.at < 0.35;
  /** Stopped on the problem. */
  const stuck = !moving && step === failed && failed >= 0;
  const phone = run.device === "Phone";
  const says = (s: ReplayStep) => (fixed && s.fixed) || s.text;

  /** Another finding, or the same one with the fix. With reduced motion it opens on the moment that matters. */
  const open = (next: ReplayRun, withFix: boolean) => {
    setId(next.id);
    setFixed(withFix);
    take(reduced ? (withFix ? LENGTH : failsAt(next)) : 0, !reduced);
  };

  // the cursor goes to the real place of each control, whatever the size of the window
  const [spot, setSpot] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const area = stage.current;
    if (!area) return;
    const place = () => {
      const el = area.querySelector(`[data-spot~="${target}"]`);
      if (!el) return;
      const a = area.getBoundingClientRect();
      const [x, y] = REST[target].at(el.getBoundingClientRect());
      setSpot({ x: x - a.left, y: y - a.top });
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(area);
    // the German page scrolls up a little, and the control with it
    area.addEventListener("transitionend", place);
    return () => {
      ro.disconnect();
      area.removeEventListener("transitionend", place);
    };
  }, [target, id, fixed, now.scene, now.panel.action]);

  const onKey = (e: KeyboardEvent) => {
    const by = {
      ArrowLeft: -0.5,
      ArrowDown: -0.5,
      ArrowRight: 0.5,
      ArrowUp: 0.5,
    }[e.key];
    if (!by) return;
    e.preventDefault();
    take(t + by);
  };

  const chip =
    "flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[0.5rem] border border-white/[0.1] bg-white/[0.045] px-[0.625rem] font-medium text-[#e0e0de] transition hover:border-white/[0.3] hover:text-white active:scale-[0.97]";
  const field =
    "flex items-center rounded-[0.625rem] border transition-colors duration-300";

  return (
    <div
      ref={box}
      className="grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[1.25rem] border border-line-strong bg-card font-ui lg:grid-cols-[minmax(0,1fr)_25.5rem]"
    >
      {/* the checkout */}
      <div className="flex min-w-0 flex-col">
        <div
          ref={stage}
          className="relative flex flex-1 items-center justify-center overflow-hidden px-4 py-6 sm:p-9 lg:min-h-[36rem]"
          style={{
            background:
              "radial-gradient(24rem 16rem at 50% 55%, #1b1b19, transparent) #080808",
          }}
        >
          <div
            className={`w-full overflow-hidden rounded-[0.875rem] border border-[#2a2a2a] bg-[#111] shadow-[0_1.5rem_4rem_rgb(0_0_0/0.5)] transition-opacity duration-500 ${now.left ? "opacity-40" : ""} ${phone ? "max-w-[21rem]" : "max-w-[37rem]"}`}
          >
            <div className="flex h-10 items-center gap-3 border-b border-[#222] bg-[#0d0d0d] px-4 text-[max(0.8125rem,12px)] text-[#8a8a8a]">
              <span aria-hidden="true" className="flex gap-[0.375rem]">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="size-2 rounded-full bg-[#2e2e2e]" />
                ))}
              </span>
              <span className="mx-auto truncate pr-9">
                {ADDRESS[now.scene]}
              </span>
            </div>
            <div className="relative h-[27rem] overflow-hidden">
              {now.scene === "german" ? (
                <div className="flex h-full flex-col">
                  <div
                    className={`px-4 pt-4 transition-transform duration-300 ${now.error && fixed ? "-translate-y-[3.25rem]" : ""}`}
                    lang="de"
                  >
                    <p
                      data-spot="start"
                      className="serif text-[1.5rem] leading-7 text-ink"
                    >
                      {german.title}
                    </p>
                    {[
                      {
                        label: german.card,
                        value: "•••• 4242",
                        spot: undefined,
                      },
                      {
                        label: german.expiry,
                        value: now.expiry,
                        spot: "expiry leave",
                      },
                    ].map(({ label, value, spot: name }) => (
                      <div
                        key={label}
                        className="mt-3 text-[max(0.875rem,12px)]"
                      >
                        <p className="leading-5 text-[#9a9a9a]">{label}</p>
                        <p
                          data-spot={name}
                          className={`${field} mt-1 h-10 border-[#2c2c2c] px-3 tabular-nums text-ink`}
                        >
                          {value}
                        </p>
                      </div>
                    ))}
                    <p
                      className={`mt-2 w-[17rem] text-[0.9375rem] leading-[1.1875rem] text-danger transition-opacity duration-200 ${now.error ? "" : "opacity-0"} ${now.measured && fixed ? "outline-1 outline-offset-4 outline-dashed outline-success" : ""}`}
                    >
                      {german.error}
                    </p>
                  </div>
                  {/* the bar sits 38 of 57 px over the message, just as it was measured */}
                  <div className="relative z-10 -mt-[2.375rem] flex min-h-0 flex-1 flex-col bg-[#171717] shadow-[0_-1px_0_#2c2c2c]">
                    <div className="relative p-3">
                      <span
                        data-spot="send"
                        className="flex h-11 items-center justify-center rounded-full bg-cream text-[0.9375rem] font-medium text-[#141414]"
                        lang="de"
                      >
                        {german.pay}
                      </span>
                      {now.measured && !fixed && (
                        <span className="absolute inset-x-4 top-0 h-[2.375rem] outline-1 outline-dashed outline-danger" />
                      )}
                      {now.measured && (
                        <span
                          className={`absolute whitespace-nowrap rounded-[0.25rem] px-[0.375rem] text-[max(0.75rem,12px)] font-semibold leading-5 text-[#10140f] ${fixed ? "right-4 top-0 -translate-y-full bg-success" : "right-6 top-[1.125rem] bg-danger"}`}
                        >
                          {now.measured}
                        </span>
                      )}
                    </div>
                    <div
                      aria-hidden="true"
                      className="flex min-h-0 flex-1 flex-col gap-1.5 bg-[#0b0b0b] p-2"
                    >
                      {[10, 9, 7].map((n) => (
                        <div
                          key={n}
                          className="flex min-h-0 flex-1 justify-center gap-1.5"
                        >
                          {Array.from({ length: n }, (_, k) => (
                            <span
                              key={k}
                              className="w-[8.4%] rounded-[0.25rem] bg-[#232323]"
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-4 sm:p-6">
                  <div className="flex items-baseline justify-between">
                    <p className="serif text-[1.625rem] leading-8 text-ink">
                      {replayDemo.shop}
                    </p>
                    <p
                      data-spot="start"
                      className="text-[max(0.8125rem,12px)] text-[#8a8a8a]"
                    >
                      Cart / <span className="text-[#dcdcda]">Checkout</span>
                    </p>
                  </div>
                  <div className="mt-4 grid gap-4 sm:grid-cols-[10.5rem_minmax(0,1fr)] sm:gap-6">
                    <div className="flex items-center gap-3 sm:flex-col sm:items-stretch">
                      <span className="flex size-12 shrink-0 items-center justify-center rounded-[0.625rem] border border-[#262626] bg-[#161615] text-[#8c8a84] sm:h-[9.5rem] sm:w-full">
                        <svg
                          viewBox="0 0 48 48"
                          aria-hidden="true"
                          className="size-7 sm:size-16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinejoin="round"
                        >
                          <path d="M14 8h20l3 7v25H11V15l3-7Zm-3 7h26" />
                          <ellipse
                            cx="24"
                            cy="28"
                            rx="5"
                            ry="7"
                            transform="rotate(28 24 28)"
                          />
                          <path d="M21 34c3-3 1-8 6-12" />
                        </svg>
                      </span>
                      <div>
                        <p className="text-[0.9375rem] font-medium leading-5 text-ink">
                          {item.name}
                        </p>
                        <p className="mt-0.5 text-[max(0.8125rem,12px)] leading-5 text-[#8a8a8a]">
                          {item.size}
                        </p>
                      </div>
                    </div>
                    <div className="text-[max(0.875rem,12px)]">
                      <p
                        className={`${field} h-11 justify-between border-[#262626] px-3 text-[#b4b4b2]`}
                      >
                        Card{" "}
                        <span className="tabular-nums text-ink">•••• 4242</span>
                      </p>
                      <div className="mt-2 grid h-11 grid-cols-[1fr_auto] items-center gap-2">
                        <span
                          className={`${field} h-11 border-[#262626] px-3 ${now.typed ? "text-ink" : "text-[#7f7f7f]"}`}
                        >
                          {now.typed || "Promo code"}
                        </span>
                        <span
                          data-spot="apply"
                          className={`${field} h-11 w-[5.75rem] justify-center gap-1 font-medium ${now.applied ? "border-[#3a3a3a] bg-[#1e1e1d] text-ink" : "border-[#333] text-ink"}`}
                        >
                          {now.applied && (
                            <Icon
                              name="check"
                              className="size-4"
                              stroke={2.2}
                            />
                          )}
                          {now.applied ? "Applied" : "Apply"}
                        </span>
                      </div>
                      <dl className="mt-4 grid grid-cols-[1fr_auto] gap-y-1 leading-6">
                        <dt className="text-[#9a9a9a]">Subtotal</dt>
                        <dd className="text-right text-ink">${PRICE}</dd>
                        <dt className="text-[#9a9a9a]">Discount</dt>
                        <dd
                          className={`text-right transition-colors duration-300 ${now.lost ? "text-danger" : "text-ink"}`}
                        >
                          {now.off ? `−$${now.off}` : "$0"}
                        </dd>
                        <dt className="mt-2 border-t border-[#242424] pt-2 text-[1rem] font-medium text-ink">
                          Total
                        </dt>
                        <dd
                          className={`mt-2 border-t border-[#242424] pt-2 text-right text-[1rem] font-semibold transition-colors duration-300 ${now.lost ? "text-danger" : fixed && now.button.startsWith("Paid") ? "text-success" : "text-ink"}`}
                        >
                          ${now.total}
                        </dd>
                      </dl>
                      <span
                        data-spot="pay"
                        className="mt-3 flex h-11 items-center justify-center rounded-full bg-cream font-medium text-[#141414]"
                      >
                        {now.button}
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {now.scene === "bank" && (
                <Scene>
                  <Icon name="lock" className="size-7 text-[#a8a8a6]" />
                  <p className="mt-4 text-[1.125rem] font-medium leading-6 text-ink">
                    {bank.title}
                  </p>
                  <p className="mt-1 text-[0.9375rem] leading-6 text-[#9a9a9a]">
                    {replayDemo.shop}, card •••• 4242
                  </p>
                  <p className="mt-4 text-[2rem] font-medium leading-9 tabular-nums text-ink">
                    ${now.total}
                  </p>
                  <span className="mt-6 flex gap-2 text-[0.9375rem] font-medium">
                    <span className="flex h-11 w-[7rem] items-center justify-center rounded-[0.5rem] border border-[#333] text-[#c4c4c2]">
                      {bank.cancel}
                    </span>
                    <span
                      data-spot="approve"
                      className="flex h-11 w-[7rem] items-center justify-center rounded-[0.5rem] bg-[#e4e4e2] text-[#141414]"
                    >
                      {bank.approve}
                    </span>
                  </span>
                </Scene>
              )}
              {now.scene === "result" && (
                <Scene>
                  <Icon
                    name={
                      now.panel === slow.before
                        ? "alert"
                        : now.panel === slow.paid
                          ? "check"
                          : "clock"
                    }
                    className={`size-8 ${now.panel === slow.paid ? "text-success" : "text-[#a8a8a6]"}`}
                  />
                  <p className="mt-4 text-[1.25rem] font-medium leading-7 text-ink">
                    {now.panel.title}
                  </p>
                  <p className="mt-1 text-[0.9375rem] leading-6 text-[#9a9a9a]">
                    {now.panel.text}
                  </p>
                  <span
                    className="mt-6 flex h-11 items-center"
                    data-spot="again"
                  >
                    {now.panel.action && (
                      <span className="flex h-11 items-center rounded-full bg-cream px-6 text-[0.9375rem] font-medium text-[#141414]">
                        {now.panel.action}
                      </span>
                    )}
                  </span>
                </Scene>
              )}
            </div>
          </div>
          {stuck && (
            <span
              key={id}
              aria-hidden="true"
              className="fault pointer-events-none absolute inset-0 rounded-t-[1.1875rem] lg:rounded-tr-none"
            />
          )}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 transition duration-[600ms] ease-[cubic-bezier(0.3,0.8,0.3,1)]"
            style={
              spot
                ? { transform: `translate(${spot.x}px, ${spot.y}px)` }
                : { opacity: 0 }
            }
          >
            <svg
              viewBox="0 0 20 20"
              className={`size-5 transition-transform duration-150 ${clicked ? "scale-[0.8]" : ""}`}
              fill="var(--color-highlight)"
              stroke="#0c0c0c"
              strokeWidth="1.2"
            >
              <path d="M3 2.5 17 9l-6 2-2.5 6L3 2.5Z" />
            </svg>
            <span
              key={`${id}-${target}`}
              className={`cursor-tag absolute w-fit rounded-[0.375rem] bg-highlight px-[0.4375rem] text-[max(0.75rem,12px)] font-semibold leading-5 text-[#1a1408] ${REST[target].tag}`}
            >
              Lux
            </span>
          </span>
        </div>

        {/* the timeline */}
        <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap border-t border-line px-4 py-2 sm:px-6">
          <button
            type="button"
            aria-label={moving ? "Pause replay" : "Play replay"}
            onClick={() => (moving ? take(t) : take(t >= LENGTH ? 0 : t, true))}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-cream text-[#141414] transition hover:bg-white active:scale-95"
          >
            <Icon
              name={moving ? "pause" : "play"}
              className="size-5"
              stroke={2}
            />
          </button>
          <div className="relative min-w-0 flex-1">
            <input
              type="range"
              className="scrub block"
              min={0}
              max={LENGTH}
              step={0.1}
              value={Number(t.toFixed(1))}
              onChange={(e) => take(Number(e.target.value))}
              onKeyDown={onKey}
              aria-label={`Replay: ${run.title}`}
              aria-valuetext={`${t.toFixed(1)} of ${LENGTH} seconds. ${step < 0 ? "Start" : says(run.steps[step]!)}`}
              style={{ "--at": `${(t / LENGTH) * 100}%` }}
            />
            {run.steps.map((s, i) => (
              <span
                key={s.at}
                aria-hidden="true"
                className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                  i === failed
                    ? "size-[0.6875rem] bg-danger shadow-[0_0_0_0.1875rem_#0c0c0c]"
                    : "size-[0.4375rem] bg-[#8c8c8a]"
                }`}
                style={{
                  left: `calc(0.5rem + (100% - 1rem) * ${s.at / LENGTH})`,
                  opacity: Math.abs(t - s.at) < 0.15 ? 0 : 1,
                }}
              />
            ))}
          </div>
          <span className="shrink-0 text-right text-[max(0.875rem,12px)] tabular-nums text-[#9a9a9a]">
            {t.toFixed(1)}s
          </span>
          <ToggleGroup.Root
            ref={modeTabs}
            type="single"
            value={fixed ? "after" : "before"}
            onValueChange={(v) => v && open(run, v === "after")}
            aria-label="Fix"
            className="relative flex h-10 shrink-0 items-center rounded-[0.625rem] max-sm:w-full border border-line-strong bg-[#111] px-[0.1875rem] text-[max(0.875rem,12px)] font-medium"
          >
            <span
              className="glide rounded-[0.4375rem] bg-[#262626]"
              aria-hidden="true"
            />
            {(["before", "after"] as const).map((m) => (
              <ToggleGroup.Item
                key={m}
                value={m}
                data-glide={m}
                className={`relative flex h-8 cursor-pointer items-center justify-center rounded-[0.4375rem] px-[0.625rem] max-sm:flex-1 transition-colors active:text-white/70 sm:px-3 ${(m === "after") === fixed ? "text-ink" : "text-[#8f8f8f] hover:text-white"}`}
              >
                {modes[m]}
              </ToggleGroup.Item>
            ))}
          </ToggleGroup.Root>
        </div>
      </div>

      {/* the finding, and everything recorded on the way to it */}
      <div className="flex flex-col border-t border-line p-4 sm:p-6 lg:border-l lg:border-t-0">
        <ToggleGroup.Root
          ref={tabs}
          type="single"
          value={id}
          onValueChange={(v) => {
            const next = runs.find((r) => r.id === v);
            if (next) open(next, false);
          }}
          aria-label="Finding"
          className="relative flex h-11 w-full items-center rounded-[0.625rem] border border-line-strong bg-[#111] px-[0.1875rem] text-[0.9375rem] font-medium"
        >
          <span
            className="glide rounded-[0.4375rem] bg-[#262626]"
            aria-hidden="true"
          />
          {runs.map((r) => (
            <ToggleGroup.Item
              key={r.id}
              value={r.id}
              data-glide={r.id}
              aria-label={
                r.title.toLowerCase().includes(r.tab.toLowerCase())
                  ? r.title
                  : `${r.tab}, ${r.title}`
              }
              className={`relative flex h-9 flex-1 cursor-pointer items-center justify-center rounded-[0.4375rem] transition-colors active:text-white/70 ${id === r.id ? "text-ink" : "text-[#8f8f8f] hover:text-white"}`}
            >
              {r.tab}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
        <div className="mt-4 flex items-center justify-between gap-3">
          <h3 className="font-sans text-[1.125rem] max-sm:text-[1rem] max-sm:tracking-[-0.01em] font-[650] leading-6 text-ink">
            {run.title}
          </h3>
          <span className="shrink-0 text-[max(0.875rem,12px)] font-medium leading-6">
            {fixed ? (
              <span className="inline-flex items-center gap-[0.4em] text-success">
                <Icon name="check" className="size-[1.1em]" stroke={2.2} />
                Fixed
              </span>
            ) : (
              <SeverityMark level={finding.severity} />
            )}
          </span>
        </div>
        <p className="mt-1 flex items-center gap-[0.375rem] text-[max(0.875rem,12px)] leading-5 text-[#8a8a8a]">
          <Icon name={phone ? "phone" : "laptop"} className="size-4" />
          {finding.page}, {phone ? "360 px wide" : "1440 px wide"}
        </p>
        <ol className="mt-3 flex flex-col gap-1">
          {run.steps.map((s, i) => {
            const on = i === step;
            const bad = i === failed;
            return (
              <li key={s.at}>
                <button
                  type="button"
                  aria-current={on ? "step" : undefined}
                  onClick={() => take(s.at)}
                  className={`grid min-h-[3.25rem] w-full cursor-pointer grid-cols-[1.75rem_1fr_auto] items-center rounded-[0.625rem] border px-3 py-1 max-sm:grid-cols-[1.5rem_1fr_auto] max-sm:px-2 text-left transition-colors duration-200 ${
                    on
                      ? bad
                        ? "border-danger/50 bg-danger/[0.08]"
                        : "border-white/[0.12] bg-white/[0.05]"
                      : "border-transparent hover:bg-white/[0.03]"
                  }`}
                >
                  <Icon
                    name={KINDS[kindOf(s)].icon}
                    className={`size-[1.0625rem] ${bad ? "text-danger" : "text-[#8a8a8a]"}`}
                  />
                  <span>
                    <span className="block text-[max(0.75rem,12px)] leading-4 text-[#8a8a8a]">
                      {KINDS[kindOf(s)].name}
                    </span>
                    <span
                      className={`block text-[0.9375rem] font-medium leading-5 ${on ? "text-white" : "text-[#c8c8c6]"}`}
                    >
                      {says(s)}
                    </span>
                  </span>
                  <span
                    className={`pl-2 text-[max(0.8125rem,12px)] tabular-nums ${bad ? "text-danger" : on ? "text-[#858585]" : "text-[#7f7f7f]"}`}
                  >
                    {s.at.toFixed(1)}s
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-auto min-h-[7rem] border-t border-line pt-4 max-lg:mt-4">
          <p className="min-h-10 text-[0.9375rem] font-medium leading-5 text-[#dcdcda]">
            {fixed ? run.fixed : run.end}
          </p>
          <p className="mt-2 flex items-center justify-between gap-2 text-[max(0.875rem,12px)]">
            <span className="flex min-w-0 items-center gap-2 font-medium text-[#dcdcda]">
              <Icon name="pull" className="size-4 shrink-0 text-[#8a8a8a]" />
              Pull request {pull}
            </span>
            {fixed ? (
              <ActionLink
                to={{ href: "#console", view: `findings/${run.finding}` }}
                className={chip}
              >
                {replayDemo.fixLink}
                <Icon name="out" className="size-4" />
              </ActionLink>
            ) : (
              <button
                type="button"
                onClick={() => open(run, true)}
                className={chip}
              >
                {replayDemo.seeFix}
                <Icon name="chevron" className="size-4" />
              </button>
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
