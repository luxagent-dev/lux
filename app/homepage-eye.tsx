"use client";

import { useEffect, useRef } from "react";
import styles from "./homepage.module.css";

// The eye above the headline, drawn in square cells. It opens when the page
// loads, looks toward the pointer, and blinks when a visitor copies the prompt.
// It draws only while something moves.
const BLINK = "lux-eye-blink";
export const blinkEye = () => window.dispatchEvent(new Event(BLINK));

// Sizes are in cells. The stylesheet sets the canvas to a whole number of
// pixels per cell in the same proportions.
const COLUMNS = 54;
const ROWS = 27;
const PUPIL = 4.6;
const IRIS = 10.6;
const OPEN_MS = 700;
const BLINK_MS = 420;

const BLUE = [
  "#06112b",
  "#0a2552",
  "#0e417d",
  "#1463a6",
  "#1d8ccd",
  "#36b6e8",
  "#7fdcff",
  "#d2f5ff",
];
const GOLD = ["#2a1606", "#5c320c", "#9a5a14", "#d68f2a", "#f5c05a", "#ffe6a6"];
const WHITE = ["#0a0f29", "#0f1638", "#151f4a", "#1c295c", "#23336d"];
const UPPER_LID = "#3a50a8";
const LOWER_LID = "#2fa8dc";

const clamp = (value: number, low = 0, high = 1) =>
  Math.min(high, Math.max(low, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const pick = (colors: string[], value: number) =>
  colors[Math.round(clamp(value) * (colors.length - 1))]!;

// Smooth random values that repeat every time the eye is drawn.
function grain(x: number, y: number) {
  const at = (column: number, row: number) => {
    const n = Math.sin((row * 64 + column) * 127.1 + 31.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const column = Math.floor(x);
  const row = Math.floor(y);
  const u = ease(x - column);
  const v = ease(y - row);
  const top = at(column, row) * (1 - u) + at(column + 1, row) * u;
  const bottom = at(column, row + 1) * (1 - u) + at(column + 1, row + 1) * u;
  return top * (1 - v) + bottom * v;
}

// The color of one cell, or nothing outside the lids and inside the pupil.
// `x` and `y` are from the eye's center; `gaze` moves the iris in whole cells.
function cellColor(
  x: number,
  y: number,
  open: number,
  gaze: { x: number; y: number },
) {
  const lid = (ROWS / 2) * open * (1 - (x / (COLUMNS / 2)) ** 2);
  const toLid = lid - Math.abs(y);
  if (toLid < 0) return undefined;
  if (toLid < 1.2) return y > 0 ? LOWER_LID : UPPER_LID;
  const dx = x - gaze.x;
  const dy = y - gaze.y;
  const distance = Math.hypot(dx, dy);
  if (distance < PUPIL) return undefined;
  if (distance >= IRIS)
    return pick(
      WHITE,
      ease(clamp(toLid / 12)) * 0.75 + 0.25 * grain(x / 12 + 9, y / 12 + 9),
    );
  const depth = (distance - PUPIL) / (IRIS - PUPIL);
  const angle = Math.atan2(dy, dx);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const fiber = Math.sin(
    angle * 14 + 7 * grain(4 + 2.4 * cos, 4 + 2.4 * sin + depth),
  );
  const light =
    (0.86 -
      0.5 * depth +
      0.24 * Math.exp(-(((depth - 0.16) / 0.07) ** 2)) +
      0.15 * fiber) *
    (depth > 0.86 ? 0.32 : 1) *
    (0.5 + 0.5 * ease(clamp(toLid / 4)));
  return depth < 0.2 + 0.12 * grain(3 + 2 * cos, 3 + 2 * sin)
    ? pick(GOLD, light * 0.95 + 0.05)
    : pick(BLUE, light);
}

function draw(
  canvas: HTMLCanvasElement,
  open: number,
  gaze: { x: number; y: number },
) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const density = Math.min(devicePixelRatio, 2);
  const width = Math.round(canvas.clientWidth * density);
  const height = Math.round(canvas.clientHeight * density);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const cell = canvas.clientWidth / COLUMNS;
  context.setTransform(density, 0, 0, density, 0, 0);
  context.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  for (let row = 0; row < ROWS; row++)
    for (let column = 0; column < COLUMNS; column++) {
      const color = cellColor(
        column + 0.5 - COLUMNS / 2,
        row + 0.5 - ROWS / 2,
        open,
        gaze,
      );
      if (!color) continue;
      context.fillStyle = color;
      context.fillRect(column * cell, row * cell, cell - 1, cell - 1);
    }
  // Scan lines, only over the cells.
  context.globalCompositeOperation = "source-atop";
  context.fillStyle = "#0000004d";
  for (let y = 0; y < canvas.clientHeight; y += 3)
    context.fillRect(0, y, canvas.clientWidth, 1);
  context.globalCompositeOperation = "source-over";
}

// How far the lids are apart during a blink that started `time` ago.
function blinkOpening(time: number) {
  const t = time / BLINK_MS;
  if (t >= 1) return 1;
  if (t < 0.3) return 1 - t / 0.3;
  return t < 0.42 ? 0 : easeOut((t - 0.42) / 0.58);
}

export default function HomepageEye() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const loaded = performance.now();
    let blinked = -Infinity;
    let frame = 0;
    // Where the eye looks, from -1 to 1 on each axis.
    const look = { x: 0, y: 0 };
    let target = { x: 0, y: 0 };

    function step(now: number) {
      frame = 0;
      if (still.matches) return draw(canvas!, 1, { x: 0, y: 0 });
      look.x += (target.x - look.x) * 0.14;
      look.y += (target.y - look.y) * 0.14;
      const opening = easeOut(clamp((now - loaded) / OPEN_MS));
      draw(
        canvas!,
        // Closed lids still show as a line.
        Math.max(0.08, opening * blinkOpening(Math.max(0, now - blinked))),
        { x: Math.round(look.x * 5), y: Math.round(look.y * 2) },
      );
      if (
        opening < 1 ||
        now - blinked < BLINK_MS ||
        Math.hypot(target.x - look.x, target.y - look.y) > 0.01
      )
        wake();
    }
    function wake() {
      frame ||= requestAnimationFrame(step);
    }
    function follow(event: PointerEvent) {
      if (still.matches || event.pointerType === "touch") return;
      const box = canvas!.getBoundingClientRect();
      target = {
        x: clamp((event.clientX - box.left - box.width / 2) / 420, -1, 1),
        y: clamp((event.clientY - box.top - box.height / 2) / 320, -1, 1),
      };
      wake();
    }
    function blink() {
      if (still.matches) return;
      blinked = performance.now();
      wake();
    }

    // Reports the first size too, which draws the eye.
    const resized = new ResizeObserver(wake);
    resized.observe(canvas);
    still.addEventListener("change", wake);
    window.addEventListener("pointermove", follow, { passive: true });
    window.addEventListener(BLINK, blink);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      still.removeEventListener("change", wake);
      window.removeEventListener("pointermove", follow);
      window.removeEventListener(BLINK, blink);
    };
  }, []);

  return <canvas ref={ref} className={styles.eye} aria-hidden="true" />;
}
