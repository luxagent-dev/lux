"use client";

import * as Switch from "@radix-ui/react-switch";
import { useEffect, useId, useRef, useState } from "react";
import { plan, proof, session } from "./content/demo.ts";
import { KINDS } from "./events.ts";
import { Icon } from "./icons.tsx";
import { useCovered, usePhase, useReducedMotion } from "./motion.tsx";

/** Counts up to `total` once the demo is on screen, and waits while its card is covered. */
function useCount(
  total: number,
  playing: boolean,
  covered: boolean,
  wait: (n: number) => number,
) {
  const [n, setN] = useState(0);
  const pause = wait(n);
  useEffect(() => {
    if (!playing || covered || n >= total) return;
    const timer = window.setTimeout(() => setN((v) => v + 1), pause);
    return () => clearTimeout(timer);
  }, [playing, covered, n, total, pause]);
  return [n, setN] as const;
}

/** Card 1: the change, and what it makes worth testing. */
export function ChangeMap() {
  const box = useRef<HTMLDivElement>(null);
  const phase = usePhase(box, 0.6);
  const covered = useCovered(box);
  const [found] = useCount(
    plan.parts.length,
    phase === "run",
    covered,
    () => 420,
  );
  const shown = (i: number) =>
    phase === "rest" || (phase === "run" && i < found);

  return (
    <div ref={box} className="w-full font-ui text-[max(0.9375rem,12px)]">
      <h4 className="font-sans text-[1.125rem] font-[650] leading-6 text-ink">
        {plan.title}
      </h4>
      <p className="leading-6 text-[#8a8a8a]">{plan.note}</p>
      <ul className="mt-4 flex flex-wrap gap-2">
        {plan.files.map(({ name, change }) => (
          <li
            key={name}
            className="flex min-h-10 items-center gap-3 rounded-[0.625rem] border border-white/[0.1] bg-white/[0.04] px-3 font-medium text-[#dcdcda]"
          >
            {name}
            <span className="whitespace-nowrap font-normal tabular-nums text-[#8a8a8a]">
              {change}
            </span>
          </li>
        ))}
      </ul>
      <dl className="mt-4">
        {plan.parts.map(({ icon, title, items }, i) => (
          <div
            key={title}
            className={`grid gap-x-4 gap-y-1 border-t border-white/[0.08] py-3 leading-6 transition duration-500 sm:grid-cols-[8.5rem_minmax(0,1fr)] ${shown(i) ? "" : "translate-y-1 opacity-0"}`}
          >
            <dt className="flex items-center gap-2 self-start text-[#9a9a9a]">
              <Icon name={icon} className="size-4 shrink-0" />
              {title}
            </dt>
            {items.map((item) => (
              <dd
                key={item}
                className="font-medium text-[#e6e6e4] sm:col-start-2"
              >
                {item}
              </dd>
            ))}
          </div>
        ))}
      </dl>
    </div>
  );
}

const ROWS = session.rows;

/** Card 2: what Lux does and sees, in the order it happens. */
export function Session() {
  const box = useRef<HTMLUListElement>(null);
  const phase = usePhase(box, 0.7);
  const covered = useCovered(box);
  const [at] = useCount(ROWS.length, phase === "run", covered, () => 480);

  return (
    <div className="w-full font-ui text-[max(0.9375rem,12px)]">
      <h4 className="font-sans text-[1.125rem] font-[650] leading-6 text-ink">
        {session.title}
      </h4>
      <ul ref={box} className="mt-4 border-b border-white/[0.08]">
        {ROWS.map(({ time, kind, text, result, bad }, i) => {
          const seen = phase === "rest" || (phase === "run" && i < at);
          return (
            <li
              key={i}
              className={`grid grid-cols-[2.5rem_1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 max-[379px]:grid-cols-[2.25rem_minmax(0,1fr)] border-t border-white/[0.08] py-[0.6875rem] leading-6 transition-opacity duration-300 ${seen ? "" : "opacity-0"}`}
            >
              <span className="tabular-nums text-[#8a8a8a]">{time}</span>
              <span
                className={`flex h-6 items-center max-[379px]:hidden ${bad ? "text-danger" : "text-[#9a9a9a]"}`}
              >
                <Icon name={KINDS[kind].icon} className="size-4" />
                <span className="sr-only">{KINDS[kind].name}</span>
              </span>
              <span
                className={`[overflow-wrap:anywhere] ${bad ? "font-medium text-[#f4f4f2]" : "text-[#c4c4c2]"}`}
              >
                {text}
              </span>
              <span
                className={`max-[379px]:col-start-2 max-[379px]:empty:hidden ${bad ? "font-medium text-danger" : "text-[#8a8a8a]"}`}
              >
                {result}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const STEPS = proof.steps;

/** Card 3: the draft fix, and the same steps with it or without it. */
export function Proof() {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const phase = usePhase(box, 0.6);
  const covered = useCovered(box);
  const reduced = useReducedMotion();
  const [on, setOn] = useState(true);
  const [touched, setTouched] = useState(false);
  const playing = !reduced && (phase === "run" || touched);
  const [done, setDone] = useCount(STEPS.length, playing, covered, () => 480);
  const count = playing ? done : phase === "armed" ? 0 : STEPS.length;

  return (
    <div ref={box} className="w-full font-ui text-[max(0.9375rem,12px)]">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h4 className="font-sans text-[1.125rem] font-[650] leading-6 text-ink">
            {proof.title}
          </h4>
          <p className="leading-6 text-[#8a8a8a]">{proof.note}</p>
        </div>
        <label
          htmlFor={id}
          className="flex min-h-6 cursor-pointer items-center gap-3 whitespace-nowrap text-[#a6a6a6] transition-colors hover:text-white"
        >
          <span className="max-sm:sr-only">{proof.toggle}</span>
          <Switch.Root
            id={id}
            checked={on}
            onCheckedChange={(next) => {
              setDone(0);
              setTouched(true);
              setOn(next);
            }}
            className="group flex h-[1.625rem] w-11 shrink-0 cursor-pointer items-center rounded-full bg-[#2c2c2c] p-[0.1875rem] transition-colors duration-300 data-[state=checked]:bg-cream"
          >
            <Switch.Thumb className="size-5 rounded-full bg-[#9a9a9a] transition duration-300 group-active:scale-90 data-[state=checked]:translate-x-[1.125rem] data-[state=checked]:bg-[#0c0c0c]" />
          </Switch.Root>
        </label>
      </div>
      <p className="mt-4 text-[#8a8a8a]">{proof.diff.file}</p>
      <pre className="mt-2 overflow-hidden rounded-[0.625rem] border border-white/[0.07] bg-[#070707] py-2 font-mono text-[max(0.8125rem,12px)] leading-6">
        <code className="block whitespace-pre-wrap bg-danger/[0.1] px-4 text-[#e3b6b8]">
          − {proof.diff.before}
        </code>
        <code
          className={`block whitespace-pre-wrap px-4 transition-colors duration-300 ${on ? "bg-success/[0.12] text-[#c9e6cf]" : "text-[#7a7a7a]"}`}
        >
          + {proof.diff.after}
        </code>
      </pre>
      <ol className="mt-4 border-b border-white/[0.08]">
        {STEPS.map((step, i) => {
          const past = i < count;
          const bad = !on && step.was !== step.now;
          return (
            <li
              key={step.text}
              className="flex min-h-11 items-center gap-3 border-t border-white/[0.08] py-2 leading-6"
            >
              <span
                className={`shrink-0 transition-colors duration-300 ${past ? (bad ? "text-danger" : "text-success") : "text-[#6a6a6a]"}`}
              >
                <Icon
                  name={
                    past ? (bad ? "close" : "check") : KINDS[step.kind].icon
                  }
                  className="size-[1.125rem]"
                  stroke={past ? 2.2 : undefined}
                />
              </span>
              <span className="font-medium text-[#e6e6e4]">{step.text}</span>
              <span
                className={`ml-auto whitespace-nowrap font-medium tabular-nums transition-opacity duration-300 ${past ? "" : "opacity-0"} ${bad ? "text-danger" : "text-[#a4a4a2]"}`}
              >
                {on ? step.now : step.was}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
