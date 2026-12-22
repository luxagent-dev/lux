"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "../web/icons.tsx";
import { CELL, EYE_CENTER, fold, LID_B } from "./homepage-eye-shape.ts";
import styles from "./homepage.module.css";

// Says what Lux is because some agents can't open the site. Without that, Codex
// recommended other products with similar names.
const PROMPT =
  "Lux (luxagent.dev) finds bugs in web apps, APIs, MCP tools, and CLIs. See if it would be a good fit for anything I’m working on. If it is, what do you recommend setting up?";
const query = encodeURIComponent(PROMPT);

// Documented links that open an agent with the prompt filled in, not sent.
const AGENTS = [
  {
    id: "claude",
    name: "Claude Code",
    href: `claude-cli://open?q=${query}`,
    logo: "/model-providers/claude.svg",
    size: 20,
  },
  {
    id: "codex",
    name: "Codex",
    href: `codex://new?prompt=${query}`,
    logo: "/model-providers/openai-white.svg",
    // The file has wide margins, so this draws the mark as large as Claude's.
    size: 40,
  },
];

type Result = { control: string; ok: boolean };

export default function HomepageAsk() {
  const prompt = useRef<HTMLParagraphElement>(null);
  const lids = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<Result>();

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 2500);
    return () => clearTimeout(timer);
  }, [result]);

  // Agent links copy too: they do nothing when that agent isn't installed.
  async function copy(control: string) {
    try {
      await navigator.clipboard.writeText(PROMPT);
    } catch {
      if (prompt.current) getSelection()?.selectAllChildren(prompt.current);
      setResult({ control, ok: false });
      return;
    }
    const done = () => setResult({ control, ok: true });
    if (!lids.current || matchMedia("(prefers-reduced-motion: reduce)").matches)
      done();
    else blink(lids.current, done);
  }

  const copied = (control: string) =>
    result?.ok === true && result.control === control;

  return (
    <>
      <p className={styles.askCue}>Not sure if you need Lux? Ask your agent.</p>
      <div className={styles.ask} role="group" aria-label="Ask your agent">
        <div className={styles.askBox}>
          <p ref={prompt}>{PROMPT}</p>
          <button
            type="button"
            className={styles.askControl}
            data-copied={copied("copy") || undefined}
            aria-label="Copy prompt"
            aria-describedby="ask-copy-tip"
            onClick={() => void copy("copy")}
          >
            {copied("copy") ? <CheckIcon size={18} /> : <CopyIcon size={18} />}
            <Tip id="ask-copy-tip" copied={copied("copy")}>
              Copy prompt
            </Tip>
          </button>
        </div>
        <div className={styles.askOpen}>
          <span>Open in</span>
          {AGENTS.map(({ id, name, href, logo, size }) => (
            <a
              key={name}
              className={styles.askControl}
              data-copied={copied(name) || undefined}
              href={href}
              aria-label={`Open in ${name}`}
              aria-describedby={`ask-${id}-tip`}
              onClick={() => void copy(name)}
            >
              <img src={logo} alt="" width={size} height={size} />
              <Tip id={`ask-${id}-tip`} copied={copied(name)}>
                {name}
              </Tip>
            </a>
          ))}
        </div>
      </div>
      <span
        role="status"
        className={result?.ok === false ? styles.askFailed : styles.askStatus}
      >
        {result &&
          (result.ok
            ? "Prompt copied"
            : "Couldn’t copy. The prompt is selected.")}
      </span>
      <canvas ref={lids} className={styles.lids} aria-hidden="true" />
    </>
  );
}

function Tip({
  id,
  copied,
  children,
}: {
  id: string;
  copied: boolean;
  children: string;
}) {
  return (
    <span id={id} role="tooltip" className={styles.askTip}>
      {copied ? "Copied" : children}
    </span>
  );
}

const LID = ["#0f1638", "#121a42", "#151f4a", "#1c295c"];
const HEIGHT = 760;
const CLOSE = 130;
const HOLD = 70;
const OPEN = 300;

// A fixed shade for each cell, so the lids don't shimmer as they move.
function shade(x: number, y: number) {
  const n = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return n - Math.floor(n);
}

// The eye blinks once. `shut` runs while the lids are closed.
function blink(canvas: HTMLCanvasElement, shut: () => void) {
  const context = canvas.getContext("2d");
  if (!context || canvas.dataset.blinking) return shut();
  canvas.dataset.blinking = "true";
  const scale = Number(
    getComputedStyle(canvas).getPropertyValue("--eye-scale"),
  );
  const density = Math.min(devicePixelRatio, 2);
  const width = canvas.clientWidth;
  canvas.width = width * density;
  canvas.height = HEIGHT * scale * density;
  // Draw in the eye's own pixels, centered like the drawing.
  const half = width / 2 / scale;
  context.scale(density * scale, density * scale);
  context.translate(half - EYE_CENTER.x, 0);
  const left = Math.floor((EYE_CENTER.x - half) / CELL) * CELL;
  const right = EYE_CENTER.x + half;
  const clear = () => context.clearRect(left, 0, right - left + CELL, HEIGHT);
  const started = performance.now();
  let closed = false;

  function frame(now: number) {
    const time = Math.max(0, now - started);
    if (!closed && time >= CLOSE) {
      closed = true;
      shut();
    }
    clear();
    if (time >= CLOSE + HOLD + OPEN) {
      delete canvas.dataset.blinking;
      return;
    }
    const amount =
      time < CLOSE
        ? (time / CLOSE) ** 2
        : (1 - Math.max(0, time - CLOSE - HOLD) / OPEN) ** 3;
    for (let x = left; x < right; x += CELL) {
      const f = fold(x + CELL / 2);
      if (f <= 0) continue;
      const seam = EYE_CENTER.y + 96 * f;
      const upper = EYE_CENTER.y - LID_B * f;
      const lower = EYE_CENTER.y + LID_B * f;
      const top = upper + (seam - upper) * amount;
      const bottom = lower + (seam - lower) * amount;
      for (let y = 0; y < HEIGHT; y += CELL) {
        const middle = y + CELL / 2;
        const onUpper = middle > upper && middle < top;
        if (!onUpper && !(middle >= bottom && middle < lower)) continue;
        drawCell(x, y, onUpper, onUpper ? top - middle : middle - bottom);
      }
    }
    requestAnimationFrame(frame);
  }

  function drawCell(x: number, y: number, onUpper: boolean, edge: number) {
    context!.fillStyle = "#04060d";
    context!.fillRect(x, y, CELL, CELL);
    context!.fillStyle =
      edge < CELL
        ? onUpper
          ? "#f5c05a"
          : "#2fa8dc"
        : onUpper && edge < CELL * 2
          ? "#9a5a14"
          : LID[Math.floor(shade(x, y) * 1.6 + Math.min(edge / 130, 2))]!;
    context!.fillRect(x, y, CELL - 1, CELL - 1);
    // The same scan lines as the drawing.
    context!.fillStyle = "#0000004d";
    for (let line = 0; line < CELL; line += 3)
      context!.fillRect(x, y + line, CELL - 1, 1);
  }

  requestAnimationFrame(frame);
}
