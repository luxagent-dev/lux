// Builds public/homepage-eye.svg, the pixel eye behind the homepage.
//   node scripts/homepage-eye.ts          write public/homepage-eye.svg
//   node scripts/homepage-eye.ts --check  fail if the committed file differs
// The drawing is deterministic, so the page loads it as a cached static file
// instead of sending about 72 KB of inline SVG with every homepage response.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// One enormous pixel eye behind the homepage. The headline sits inside the
// pupil, the iris rings the hero, and the lids sweep out past the workspace.
//
// The drawing is composed around the desktop layout at 1440 wide: every
// position below is measured from the rendered page, so the art leaves the
// text, the navigation and the workspace window clear. The canvas runs wider
// than that, from X0, so wide screens see the corners of the eye instead of
// a stretched copy. It is drawn at a fixed size and centered; phones draw it
// smaller (see `.backdrop` in homepage.module.css).
const W = 1440;
const H = 1387;
const X0 = -480;
const VW = W - 2 * X0;
const CELL = 12;
const WINDOW = { x0: 130, y0: 509, x1: 1310, y1: 1187 };
// Logo, top links and footer links, on desktop and phones.
const CHROME = [
  { x0: 108, y0: 4, x1: 242, y1: 58 },
  { x0: 1018, y0: 4, x1: 1326, y1: 58 },
  { x0: 455, y0: 6, x1: 562, y1: 86 },
  { x0: 720, y0: 6, x1: 985, y1: 86 },
  { x0: 128, y0: 1324, x1: 384, y1: 1372 },
  { x0: 1246, y0: 1324, x1: 1312, y1: 1372 },
];
const C = { x: 720, y: 236 };
const PUPIL = 288;
const IRIS_R = 440;
const LID_A = 840;
const LID_B = 480;
const IRIS = [
  "#06112b",
  "#0a2552",
  "#0e417d",
  "#1463a6",
  "#1d8ccd",
  "#36b6e8",
  "#7fdcff",
  "#d2f5ff",
];
const WARM = ["#2a1606", "#5c320c", "#9a5a14", "#d68f2a", "#f5c05a", "#ffe6a6"];
const SCLERA = ["#0a0f29", "#0f1638", "#151f4a", "#1c295c", "#23336d"];
const CATCHLIGHT = [
  [444, 132, "#e9f7ff"],
  [456, 132, "#e9f7ff"],
  [468, 132, "#e9f7ff"],
  [444, 144, "#e9f7ff"],
  [456, 144, "#e9f7ff"],
  [468, 144, "#9fe6ff"],
  [444, 156, "#9fe6ff"],
  [468, 180, "#9fe6ff"],
  [480, 180, "#5fcff5"],
] as const;

type Box = (typeof CHROME)[number];

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ease = (t: number) => t * t * (3 - 2 * t);
const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const smooth = (a: number, b: number, v: number) =>
  ease(clamp((v - a) / (b - a)));

// Value noise with three octaves on a repeating 128 grid.
function noise(seed: number) {
  const r = random(seed);
  const grid = Array.from({ length: 128 * 128 }, () => r());
  const at = (x: number, y: number) => grid[(y & 127) * 128 + (x & 127)]!;
  const value = (x: number, y: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const u = ease(x - xi);
    const v = ease(y - yi);
    const a = at(xi, yi);
    const b = at(xi + 1, yi);
    const c = at(xi, yi + 1);
    const d = at(xi + 1, yi + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  return (x: number, y: number) =>
    value(x, y) * 0.55 + value(x * 2, y * 2) * 0.3 + value(x * 4, y * 4) * 0.15;
}

// Signed distance to a box with rounded corners.
function sdBox(x: number, y: number, b: Box, r = 8) {
  const qx = Math.abs(x - (b.x0 + b.x1) / 2) - ((b.x1 - b.x0) / 2 - r);
  const qy = Math.abs(y - (b.y0 + b.y1) / 2) - ((b.y1 - b.y0) / 2 - r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

// 0 on the navigation and footer links, rising to 1 `soft` pixels away.
const chromeClear = (x: number, y: number, soft: number) =>
  Math.min(...CHROME.map((b) => clamp(sdBox(x, y, b) / soft)));
// True when a point is fully covered by the workspace window.
const hidden = (x: number, y: number, margin: number) =>
  x > WINDOW.x0 + margin &&
  x < WINDOW.x1 - margin &&
  y > WINDOW.y0 + margin &&
  y < WINDOW.y1 - margin;

type Cell = { x: number; y: number; fill: string; o: number };

function drawEye() {
  const n = noise(31);
  const r = random(64);
  const fold = (x: number) => 1 - ((x - C.x) / LID_A) ** 2;
  const upper = (x: number) => C.y - LID_B * fold(x);
  const lower = (x: number) => C.y + LID_B * fold(x);
  const cells: Cell[] = [];
  const add = (x: number, y: number, fill: string, o = 1) =>
    cells.push({ x, y, fill, o });

  for (let y = 0; y < H; y += CELL)
    for (let x = X0; x < X0 + VW; x += CELL) {
      const px = x + CELL / 2;
      const py = y + CELL / 2;
      if (hidden(px, py, 10)) continue;
      const f = fold(px);
      if (f <= 0 || py < upper(px) || py > lower(px)) continue;
      const d = Math.hypot(px - C.x, py - C.y);
      if (d < PUPIL) continue;
      const dim = 0.3 + 0.7 * chromeClear(px, py, 30);
      const toLid = Math.min(py - upper(px), lower(px) - py);
      if (d < IRIS_R) {
        const t = (d - PUPIL) / (IRIS_R - PUPIL);
        const ang = Math.atan2(py - C.y, px - C.x);
        const fiber =
          0.5 +
          0.5 *
            Math.sin(
              ang * 22 +
                7 * n(4 + 2.4 * Math.cos(ang), 4 + 2.4 * Math.sin(ang) + t),
            );
        let v =
          0.86 -
          0.5 * t +
          0.24 * Math.exp(-(((t - 0.16) / 0.07) ** 2)) +
          0.3 * (fiber - 0.5) +
          0.1 * (n(px / 40, py / 40) - 0.5);
        // The iris ends in a dark limbal ring.
        if (t > 0.86) v *= 0.32;
        v -= 0.35 * smooth(0, 1, (C.y - py) / 420);
        v *= smooth(0, 60, toLid) * 0.6 + 0.4;
        // A gold ring around the pupil, breaking into the blue iris.
        const warm =
          t < 0.2 + 0.12 * n(3 + 2 * Math.cos(ang), 3 + 2 * Math.sin(ang));
        add(
          x,
          y,
          warm
            ? WARM[Math.round(clamp(v * 0.95 + 0.05) * 5)]!
            : IRIS[Math.round(clamp(v) * 7)]!,
          dim,
        );
        continue;
      }
      if (lower(px) - py < CELL * 1.5) {
        add(x, y, "#2fa8dc", 0.85 * dim);
        continue;
      }
      if (py - upper(px) < CELL * 1.5) {
        add(x, y, "#2b3d86", dim);
        continue;
      }
      const s = clamp(
        smooth(0, 150, toLid) * 0.75 + 0.25 * n(px / 60, py / 60) - 0.05,
      );
      add(x, y, SCLERA[Math.round(s * 4)]!, dim);
    }

  // Lashes: short pixel strokes leaving each lid.
  const lash = (
    x0: number,
    y0: number,
    dx: number,
    dy: number,
    len: number,
  ) => {
    const l = Math.hypot(dx, dy);
    for (let s = CELL; s < len; s += CELL * 0.8) {
      const gx = Math.floor((x0 + (dx / l) * s) / CELL) * CELL;
      const gy = Math.floor((y0 + (dy / l) * s) / CELL) * CELL;
      if (gy < 0 || hidden(gx, gy, 0)) continue;
      add(
        gx,
        gy,
        s > len * 0.6 ? "#4a64c4" : "#2b3d86",
        chromeClear(gx, gy, 30),
      );
    }
  };
  for (let x = X0; x < X0 + VW; x += 34) {
    const f = fold(x);
    if (f <= 0) continue;
    const slope = (-2 * (x - C.x)) / (LID_A * LID_A);
    const out = x < C.x ? -1 : 1;
    const len = 40 + 46 * (1 - f) + r() * 20;
    if (lower(x) > 0)
      lash(x, lower(x), -LID_B * slope + out * 0.5, 1, len * 0.7);
    if (upper(x) > -40) lash(x, upper(x), -LID_B * slope + out * 0.5, -1, len);
  }

  for (const [x, y, fill] of CATCHLIGHT) add(x, y, fill);
  return cells;
}

// Many cells become a few paths: one per color and opacity.
function cellPaths(cells: Cell[]) {
  const groups = new Map<string, string[]>();
  for (const c of cells) {
    const o = Math.round(c.o * 20) / 20;
    if (o <= 0) continue;
    const key = `${c.fill}|${o}`;
    const list = groups.get(key) ?? [];
    list.push(`M${c.x} ${c.y}h${CELL - 1}v${CELL - 1}h${1 - CELL}z`);
    groups.set(key, list);
  }
  return [...groups].map(([key, parts]) => {
    const [fill, o] = key.split("|");
    return { key, fill: fill!, opacity: Number(o), d: parts.join("") };
  });
}

export function homepageEyeSvg() {
  const paths = cellPaths(drawEye())
    .map((p) => `<path d="${p.d}" fill="${p.fill}" opacity="${p.opacity}"/>`)
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${X0} 0 ${VW} ${H}" width="${VW}" height="${H}">` +
    `<defs>` +
    `<pattern id="eyeScan" width="4" height="3" patternUnits="userSpaceOnUse"><rect width="4" height="1" fill="#000" opacity="0.5"/></pattern>` +
    `<radialGradient id="eyeGlow" cx="${C.x}" cy="${C.y}" r="620" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0.4" stop-color="#1d8ccd" stop-opacity="0"/>` +
    `<stop offset="0.7" stop-color="#1d8ccd" stop-opacity="0.1"/>` +
    `<stop offset="1" stop-color="#1d8ccd" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<radialGradient id="eyeVignette" cx="${C.x}" cy="${H / 4}" r="1130" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0.55" stop-color="#000" stop-opacity="0"/>` +
    `<stop offset="1" stop-color="#000" stop-opacity="0.55"/>` +
    `</radialGradient>` +
    `</defs>` +
    `<rect x="${X0}" width="${VW}" height="${H}" fill="url(#eyeGlow)"/>` +
    paths +
    `<rect x="${X0}" width="${VW}" height="${H}" fill="url(#eyeScan)" opacity="0.6"/>` +
    `<rect x="${X0}" width="${VW}" height="${H}" fill="url(#eyeVignette)"/>` +
    `</svg>\n`
  );
}

if (import.meta.main) {
  const file = resolve(import.meta.dirname, "../public/homepage-eye.svg");
  const svg = homepageEyeSvg();
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8") !== svg) {
      console.error(
        "public/homepage-eye.svg is out of date. Run node scripts/homepage-eye.ts.",
      );
      process.exit(1);
    }
  } else writeFileSync(file, svg);
}
