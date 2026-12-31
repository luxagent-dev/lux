"use client";

import { useEffect, useRef } from "react";
import { inView } from "./motion.tsx";

const REST = 1200;
const CHANGE = 300;
const EASE = "cubic-bezier(0.4, 0, 0.2, 1)";

/**
 * The letters two names share, in the order both have them, as pairs of places. Letters that
 * stand next to each other in both names count more, so "Code" travels as one word.
 */
function shared(a: string, b: string) {
  type Best = { score: number; pairs: [number, number][] };
  const none: Best = { score: 0, pairs: [] };
  const best: Best[][] = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => none),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) {
      let top =
        best[i + 1]![j]!.score > best[i]![j + 1]!.score
          ? best[i + 1]![j]!
          : best[i]![j + 1]!;
      const pairs: [number, number][] = [];
      for (let n = 0; a[i + n] && a[i + n] === b[j + n]; n++) {
        if (a[i + n] === " ") break;
        pairs.push([i + n, j + n]);
        const rest = best[i + n + 1]![j + n + 1]!;
        const score = 1.5 * (n + 1) - 0.5 + rest.score;
        if (score > top.score)
          top = { score, pairs: [...pairs, ...rest.pairs] };
      }
      best[i]![j] = top;
    }
  return best[0]![0]!.pairs;
}

/**
 * The end of a question, where one name turns into the next for as long as it is on the screen.
 * It takes the room of the longest name from the start, so nothing around it ever moves. The
 * server sends the first name, and that one stays with reduced motion or without JavaScript.
 */
export function ChangingName({ names, end }: { names: string[]; end: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  const word = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const box = slot.current!;
    const text = word.current!;
    const row = box.closest("summary")!;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const life = new AbortController();
    let at = 0;
    let seen = false;
    let timer = 0;
    let letters: HTMLSpanElement | null = null;

    /** Where each letter stands, from the start of the name. */
    const places = () => {
      const start = box.getBoundingClientRect().left;
      const range = document.createRange();
      return Array.from(text.textContent, (_, i) => {
        range.setStart(text.firstChild!, i);
        range.setEnd(text.firstChild!, i + 1);
        return range.getBoundingClientRect().left - start;
      });
    };
    const show = (index: number) => {
      letters?.remove();
      letters = null;
      at = index;
      text.textContent = names[at] + end;
      text.style.opacity = "";
    };

    const change = () => {
      const next = (at + 1) % names.length;
      const from = text.textContent;
      const to = names[next] + end;
      const before = places();
      text.style.opacity = "0";
      text.textContent = to;
      const after = places();
      const pairs = shared(from, to);
      const layer = document.createElement("span");
      const add = (
        letter: string,
        frames: Keyframe[],
        options?: KeyframeAnimationOptions,
      ) => {
        const el = document.createElement("span");
        el.textContent = letter;
        el.style.cssText = "position:absolute;left:0;top:0;white-space:pre";
        layer.append(el);
        return el.animate(frames, {
          duration: CHANGE,
          easing: EASE,
          fill: "both",
          ...options,
        });
      };
      const x = (left: number) => `translateX(${left}px)`;
      const hidden = { opacity: 0, filter: "blur(4px)" };
      const clear = { opacity: 1, filter: "blur(0)" };
      box.append(layer);
      letters = layer;
      // "both" holds each one at its end until the real text takes over
      const moves = pairs.map(([i, j]) =>
        add(from[i]!, [
          { transform: x(before[i]!) },
          { transform: x(after[j]!) },
        ]),
      );
      from.split("").forEach((letter, i) => {
        if (pairs.some(([a]) => a === i)) return;
        const transform = x(before[i]!);
        add(
          letter,
          [
            { transform, ...clear },
            { transform, ...hidden },
          ],
          { duration: CHANGE * 0.75, easing: "linear" },
        );
      });
      to.split("").forEach((letter, j) => {
        if (pairs.some(([, b]) => b === j)) return;
        const transform = x(after[j]!);
        add(
          letter,
          [
            { transform, ...hidden },
            { transform, ...clear },
          ],
          { duration: CHANGE * 0.75, delay: CHANGE * 0.25, easing: "linear" },
        );
      });
      // the end of the question is in every name, so one always moves
      moves[0]!.onfinish = () => {
        if (letters !== layer) return;
        show(next);
        plan();
      };
    };

    /**
     * Waits a full rest before the next name, or for as long as something holds it. A click puts
     * focus on the row too, but only focus from the keyboard is visible and holds it.
     */
    const plan = () => {
      const held =
        still.matches ||
        !seen ||
        document.hidden ||
        row.matches(":focus-visible");
      if (held) {
        clearTimeout(timer);
        timer = 0;
        if (still.matches) show(0);
      } else if (!letters && !timer)
        timer = window.setTimeout(() => {
          timer = 0;
          change();
        }, REST);
    };

    const io = new IntersectionObserver(
      (entries) => {
        seen = inView(entries);
        plan();
      },
      { threshold: 1 },
    );
    io.observe(box);
    const { signal } = life;
    row.addEventListener("focus", plan, { signal });
    row.addEventListener("blur", plan, { signal });
    document.addEventListener("visibilitychange", plan, { signal });
    still.addEventListener("change", plan, { signal });
    return () => {
      life.abort();
      io.disconnect();
      clearTimeout(timer);
      show(0);
    };
  }, [names, end]);

  return (
    <span
      ref={slot}
      className="relative inline-grid whitespace-nowrap *:[grid-area:1/1]"
    >
      <span ref={word}>{names[0] + end}</span>
      {names.map((name) => (
        <span
          key={name}
          data-room={name + end}
          className="invisible before:content-[attr(data-room)]"
        />
      ))}
    </span>
  );
}
