"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  animate,
  motion,
  useInView,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type MotionValue,
  type Transition,
  type Variants,
} from "motion/react";
import { useReducedMotion as useMotionPreference } from "../../../app/homepage/motion";
import { motionTokens } from "../lib/motion-tokens";
import styles from "./animated-counter.module.css";

export interface AnimatedCounterProps {
  value: number;
  label?: string;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  /** Roll every digit up from zero the first time the counter scrolls into view. */
  animateOnView?: boolean;
  /** Formatting locale. Fixed by default so server and client render the same digits. */
  locale?: string;
  /** Override both wheel and column motion when this number moves with a faster control. */
  transition?: Transition;
}

type Part =
  | { key: string; digit: number; order: number }
  | { key: string; text: string };

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const rise: Variants = {
  hidden: {
    opacity: 0,
    y: "0.3em",
    filter: `blur(${motionTokens.blur.soft}px)`,
  },
  shown: {
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: {
      duration: motionTokens.duration.standard,
      ease: [...motionTokens.ease.enter],
    },
  },
  gone: {
    opacity: 0,
    y: "-0.3em",
    filter: `blur(${motionTokens.blur.subtle}px)`,
    transition: {
      duration: motionTokens.duration.fast,
      ease: [...motionTokens.ease.standard],
    },
  },
};
const fade: Variants = {
  hidden: { opacity: 0, y: 0, filter: "blur(0px)" },
  shown: {
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: { duration: motionTokens.duration.instant },
  },
  gone: {
    opacity: 0,
    y: 0,
    filter: "blur(0px)",
    transition: { duration: motionTokens.duration.instant },
  },
};
const reveal = motionTokens.spring.smooth;

/** Split a formatted number into columns keyed by place value, so 999 → 1,000 keeps the ones column the ones column. */
function partsFor(value: number, decimals: number, locale: string): Part[] {
  const parts = new Intl.NumberFormat(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    numberingSystem: "latn",
  }).formatToParts(value);
  let place = parts.reduce(
    (count, part) => count + (part.type === "integer" ? part.value.length : 0),
    0,
  );
  let fraction = 0;
  let order = 0;
  return parts.flatMap((part, index): Part[] => {
    if (part.type === "integer")
      return Array.from(part.value).map((char) => ({
        key: `i${--place}`,
        digit: Number(char),
        order: order++,
      }));
    if (part.type === "fraction")
      return Array.from(part.value).map((char) => ({
        key: `f${fraction++}`,
        digit: Number(char),
        order: order++,
      }));
    return [
      {
        key:
          part.type === "group"
            ? `g${place}`
            : part.type === "decimal"
              ? "d"
              : `${part.type}${index}`,
        text: part.value,
      },
    ];
  });
}

/**
 * One digit on the wheel. Its offset from the wheel position decides where it sits and how visible it is. Only transform
 * and opacity change per frame (no blur filter), so ten glyphs per column stay smooth on every engine; the column's
 * feathered mask softens the edges.
 */
function Glyph({
  position,
  digit,
  base,
  decorative,
}: {
  decorative?: boolean;
  position: MotionValue<number>;
  digit: number;
  base: number;
}) {
  const offset = useTransform(
    position,
    (current) => ((((digit - current) % base) + base * 1.5) % base) - base / 2,
  );
  const y = useTransform(offset, (current) => `${current}em`);
  const opacity = useTransform(offset, (current) => {
    const distance = Math.abs(current);
    return distance >= 1 ? 0 : 1 - distance * distance;
  });
  return (
    <motion.span
      className={styles.glyph}
      aria-hidden="true"
      data-face={decorative ? digit : undefined}
      style={{ y, opacity }}
    >
      {decorative ? null : digit}
    </motion.span>
  );
}

export const digitPresence: Variants = {
  enter: { width: 0, opacity: 0 },
  center: { width: "auto", opacity: 1, transition: motionTokens.spring.morph },
  exit: { width: 0, opacity: 0, transition: motionTokens.spring.morph },
};

const presence = {
  initial: { width: 0, opacity: 0 },
  animate: { width: "auto", opacity: 1 },
  exit: { width: 0, opacity: 0 },
};

/** Keep all places moving together through carries, including when a change interrupts a roll. */
export function useRollDirection(value: number) {
  const [last, setLast] = useState({ value, direction: 1 });
  if (last.value !== value)
    setLast({ value, direction: value < last.value ? -1 : 1 });
  return last.direction;
}

/** Faces for clocks and other wheels that already have a continuous position. */
export function DigitFaces({
  position,
  base = 10,
  decorative,
}: {
  decorative?: boolean;
  position: MotionValue<number>;
  base?: number;
}) {
  return DIGITS.slice(0, base).map((item) => (
    <Glyph
      decorative={decorative}
      key={item}
      position={position}
      digit={item}
      base={base}
    />
  ));
}

type Wheel = { digit: number; target: number; revealed: boolean };

function turn(
  position: MotionValue<number>,
  state: Wheel,
  { digit, direction, reduced, base = 10, delay = 0, transition }: DigitProps,
) {
  if (state.digit === digit) {
    if (reduced && (position.isAnimating() || position.get() !== state.target))
      position.jump(state.target);
    state.revealed = true;
    return;
  }
  // On reversal, start at the visible position, even halfway through a carry.
  const current = position.get();
  const forward = (((digit - current) % base) + base) % base;
  state.target = Math.round(
    current +
      (direction < 0 && state.revealed && forward ? forward - base : forward),
  );
  state.digit = digit;
  if (reduced) position.jump(state.target);
  else
    animate(
      position,
      state.target,
      state.revealed
        ? (transition ?? motionTokens.spring.smooth)
        : { ...reveal, delay },
    );
  state.revealed = true;
}

// Motion converts visualDuration to angular frequency this way. Solve the zero-bounce spring
// directly for simulations that also need the continuous count to position labels and carries.
const frequency =
  (2 * Math.PI) / (motionTokens.spring.roll.visualDuration * 1.2);
export function advanceRoll(
  state: { x: number; v: number },
  target: number,
  dt: number,
) {
  const delta = state.x - target;
  const slope = state.v + frequency * delta;
  const decay = Math.exp(-frequency * dt);
  state.x = target + (delta + slope * dt) * decay;
  state.v = (state.v - frequency * slope * dt) * decay;
}

// Existing simulation loops bind the same glyphs to the geometry they draw each frame.
const reels = new WeakMap<
  Element,
  Wheel & { position: MotionValue<number>; value: number }
>();

export function setReelPosition(node: Element | null, value: number) {
  const position = node && reels.get(node)?.position;
  if (position && position.get() !== value) position.set(value);
}

/** Discrete totals from imperative render loops use the same interruptible spring as React counters. */
export function rollReel(
  node: Element | null,
  value: number,
  place: number,
  reduced: boolean,
) {
  const state = node && reels.get(node);
  if (!state || (state.value === value && !reduced)) return;
  const direction = value < state.value ? -1 : 1;
  state.value = value;
  turn(state.position, state, {
    digit: Math.floor(value / 10 ** place) % 10,
    direction,
    reduced,
  });
}

export function DigitReel({
  initial,
  value = initial,
  base = 10,
  bind,
}: {
  initial: number;
  value?: number;
  base?: number;
  bind?: (node: HTMLSpanElement | null) => void;
}) {
  const position = useMotionValue(initial);
  const state = useRef({
    position,
    value,
    digit: initial,
    target: initial,
    revealed: true,
  });
  return (
    <span
      data-reel=""
      className={styles.reel}
      ref={(node) => {
        if (node) reels.set(node, state.current);
        bind?.(node);
      }}
    >
      <span className={styles.sizer}>0</span>
      <DigitFaces position={position} base={base} />
    </span>
  );
}

interface DigitProps {
  digit: number;
  direction: number;
  reduced: boolean;
  base?: number;
  armed?: boolean;
  delay?: number;
  transition?: Transition;
}

/** Place inside a positioned, masked column. The transparent digit preserves font metrics and provides the readable value. */
export function RollingDigit({
  digit,
  direction,
  reduced,
  base = 10,
  armed = false,
  delay = 0,
  transition,
}: DigitProps) {
  const position = useMotionValue(armed ? 0 : digit);
  const wheel = useRef({
    digit: armed ? 0 : digit,
    target: armed ? 0 : digit,
    revealed: !armed,
  });
  useEffect(() => {
    if (!armed)
      turn(position, wheel.current, {
        digit,
        direction,
        reduced,
        base,
        delay,
        transition,
      });
  }, [armed, base, delay, digit, direction, position, reduced, transition]);
  return (
    <>
      <span className={styles.sizer}>{digit}</span>
      <DigitFaces position={position} base={base} />
    </>
  );
}

/** Mount the ten decorative faces only while this place is changing. */
function ReadoutDigit({
  digit,
  direction,
  from,
  settle,
}: {
  from: number;
  settle: () => void;
  digit: number;
  direction: number;
}) {
  const position = useMotionValue(from);
  const wheel = useRef({ digit: from, target: from, revealed: true });
  const [moving, setMoving] = useState(false);
  const filter = useTransform(position, (v) =>
    Number.isInteger(v)
      ? "none"
      : `blur(${Math.abs(Math.sin(Math.PI * v)) * 0.75}px)`,
  );
  useLayoutEffect(() => {
    if (wheel.current.digit === digit) return;
    setMoving(true);
    turn(position, wheel.current, {
      digit,
      direction,
      reduced: false,
      transition: {
        duration: 0.19,
        ease: "easeOut",
        onComplete: () => {
          setMoving(false);
          settle();
        },
      },
    });
  }, [digit, direction, position, settle]);
  return (
    <span className={styles.place}>
      <span className={moving ? styles.sizer : undefined}>{digit}</span>
      {moving && (
        <span aria-hidden="true">
          <motion.span className={styles.faces} style={{ filter }}>
            <DigitFaces position={position} decorative />
          </motion.span>
        </span>
      )}
    </span>
  );
}

// Keep integer places anchored at the decimal point when precision changes.
function places(text: string) {
  const decimal = text.indexOf(".");
  let place = (
    text.slice(0, decimal < 0 ? text.length : decimal).match(/[0-9]/g) ?? []
  ).length;
  return Array.from(text, (char) =>
    /[0-9]/.test(char) ? { place: --place, digit: Number(char) } : char,
  );
}

/** Use the underlying quantity for direction and the caller's exact text for display and copy. */
export function Readout({
  value,
  text = String(value),
}: {
  value: number;
  text?: string;
}) {
  const direction = useRollDirection(value);
  const reduced = useMotionPreference();
  // A single text run preserves native subpixel spacing at rest. Mount
  // wheels only for a transition, seeded from the previous formatted value.
  const [run, setRun] = useState<{ text: string; from?: Map<number, number> }>({
    text,
  });
  if (text !== run.text || (reduced && run.from)) {
    const from = new Map<number, number>();
    for (const part of places(run.text)) {
      if (typeof part !== "string") from.set(part.place, part.digit);
    }
    const changed =
      !reduced &&
      places(text).some(
        (part) =>
          typeof part !== "string" &&
          from.has(part.place) &&
          from.get(part.place) !== part.digit,
      );
    setRun(changed ? { text, from } : { text });
  }
  const settle = () =>
    setRun((current) => (current === run ? { text } : current));
  const { from } = run;
  return (
    <span className={styles.readout}>
      {from
        ? places(text).map((part) =>
            typeof part === "string" ? (
              part
            ) : (
              <ReadoutDigit
                key={part.place}
                digit={part.digit}
                from={from.get(part.place) ?? part.digit}
                direction={direction}
                settle={settle}
              />
            ),
          )
        : text}
    </span>
  );
}

/** Inline readouts keep their own typography and formatting, including punctuation and units. */
export function RollingTextDigits({
  text,
  direction,
  reduced,
}: {
  text: string;
  direction: number;
  reduced: boolean;
}) {
  const chars = Array.from(text);
  return chars.map((char, index) =>
    /\d/.test(char) ? (
      <span key={chars.length - index} className={styles.inlineColumn}>
        <RollingDigit
          digit={Number(char)}
          direction={direction}
          reduced={reduced}
        />
      </span>
    ) : (
      <span key={`s${chars.length - index}`}>{char}</span>
    ),
  );
}

function Column(props: DigitProps) {
  return (
    <motion.span
      className={styles.column}
      {...presence}
      transition={
        props.reduced
          ? { duration: 0 }
          : (props.transition ?? motionTokens.spring.morph)
      }
    >
      <RollingDigit {...props} />
    </motion.span>
  );
}

export function AnimatedCounter({
  value,
  label,
  prefix = "",
  suffix = "",
  decimals = 0,
  animateOnView = false,
  locale = "en-US",
  transition,
}: AnimatedCounterProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.6 });
  const reduceMotion = !!useReducedMotion();
  const direction = useRollDirection(value);
  const parts = partsFor(value, decimals, locale);
  const text = `${prefix}${parts.map((part) => ("text" in part ? part.text : part.digit)).join("")}${suffix}`;
  const armed = animateOnView && !inView;
  return (
    <span ref={ref} className={styles.counter}>
      {label && (
        <span className={styles.label}>
          <span className={styles.labelSwap}>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={label}
                className={styles.labelText}
                variants={reduceMotion ? fade : rise}
                initial="hidden"
                animate="shown"
                exit="gone"
              >
                {label}
              </motion.span>
            </AnimatePresence>
          </span>
        </span>
      )}
      <span className={styles.value} role="img" aria-label={text}>
        {prefix && <span className={styles.symbol}>{prefix}</span>}
        <AnimatePresence initial={false}>
          {parts.map((part) =>
            "digit" in part ? (
              <Column
                key={part.key}
                transition={transition}
                digit={part.digit}
                direction={direction}
                armed={armed}
                delay={0}
                reduced={reduceMotion}
              />
            ) : (
              <motion.span
                key={part.key}
                className={styles.symbol}
                {...presence}
                transition={
                  reduceMotion
                    ? { duration: 0 }
                    : (transition ?? motionTokens.spring.morph)
                }
              >
                {part.text}
              </motion.span>
            ),
          )}
        </AnimatePresence>
        {suffix && <span className={styles.symbol}>{suffix}</span>}
      </span>
    </span>
  );
}

export default AnimatedCounter;
