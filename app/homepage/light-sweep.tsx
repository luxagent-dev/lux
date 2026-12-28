"use client";

import { useEffect, useRef } from "react";
import { useReducedMotion } from "./motion.tsx";
import { mountAscii, type Scene, type Stage } from "./ascii-gl.ts";
import {
  CHARGES,
  code,
  compose,
  FADE,
  GLYPHS,
  MAX_SITES,
  PAD,
  placeNote,
  type Px,
  type Screen,
  type Site,
  type Snippet,
} from "./sundry-screen.ts";

/*
 * Lux at work. The Sundry shop, drawn in characters, sits in the dark with a few things plainly broken.
 * A light goes to one of them and stays: found, in gold, with a note that says what is wrong; the wrong
 * characters are replaced; fixed, in blue. Then it moves on to the next. One thing at a time.
 *
 * Behind a bug there is code. The outline opens into a window on the two lines that cause it, the bad one
 * is rewritten, and the window closes over a shop that works. Some bugs only show in use, so Lux presses Pay
 * itself: it charges twice, and after the fix it presses again and it charges once.
 *
 * Lux does this alone, on its own path and pace. There is one light and it is Lux's: the visitor's pointer does nothing here.
 *
 * The drawing is arranged around the measured boxes of the hero's text, so the <h1>, the paragraph and
 * the button must stay siblings inside one block of the same <section>.
 */

/**
 * The story, in the order the light tells it: the greeting, a bug in the code, one in the design, one in the words.
 * Versions of the shop take turns between Pay and the total. A part that a layout leaves out is skipped.
 */
const ORDER = ["greeting", "total", "pay", "card", "message"];
/**
 * When things happen at a stop, in seconds after the light gets there. The wrong characters are replaced
 * between fix and fixed. A bug opens on its code before that and closes after it.
 */
type Plan = {
  fix: number;
  fixed: number;
  end: number;
  open?: number;
  close?: number;
};
const PLANS: Record<string, Plan> = {
  greeting: { fix: 1.3, fixed: 2.35, end: 3.65 },
  total: { open: 1.4, fix: 4.2, fixed: 5.2, close: 6.4, end: 8.2 },
  card: { fix: 1.25, fixed: 2.3, end: 3.6 },
  pay: { open: 4.2, fix: 7.4, fixed: 8.4, close: 9.6, end: 14.1 },
  message: { fix: 1.6, fixed: 2.65, end: 4.7 },
};
/** Pay: the press and its two charges, then after the fix the press, its one charge, and a wait that shows no other follows. */
const PRESS = 0.75;
const ONE = 1.25;
const TWO = 2.15;
const AGAIN = 10.75;
const ONCE = 11.25;
const SURE = 12.35;
/** How long the window takes to open and to close. */
const OPENS = 0.55;
const LETGO = 0.4;
/** The light sets off for the next problem this long before the last note lets go. */
const EARLY = 0.55;
/**
 * Once everything is fixed it stands for a moment. Then the page goes dark and the next version of the shop
 * comes up, with other products and new problems. They change only while nothing can be seen.
 */
const HOLD = 0.7;
const DOWN = 0.6;
const UP = 0.8;
/** How visible the shop is with no light on it, and at most. It is the setting, but it has to read as a shop. */
const DARK = 0.2;
const LIT = 0.92;
const NOISE = "=+-xX08S#";

const FRAGMENT = `
uniform vec3 uLight;   /* x, y, reach */
uniform vec3 uTrail;   /* where the light was a moment ago, and how much is left of it */
uniform vec4 uSpot;    /* the part being worked on: middle, half size with its surroundings */
uniform float uFocus;  /* 1 while something is being worked on: the rest steps back */
uniform float uShow;   /* 1 while the shop is there, 0 between two versions of it */
uniform float uIn;
uniform vec4 uPart[${MAX_SITES * 2 + 3}];  /* gold, blue, own light, hidden: two per part, still broken and put right, then the charges */
uniform vec4 uKey;     /* the button Lux presses: left, top, right, bottom */
uniform float uPress;
uniform vec4 uLens;    /* the window on the code: left, top, right, bottom */
uniform vec2 uOpen;    /* how far the shop has made room in it, and how far the code is there */
uniform vec4 uType;    /* where the code starts and the size of its characters, in device pixels */
uniform vec2 uLines;   /* columns and rows of code */

/* text that slides sideways to stay centered: its cells (left, top, right, bottom) and how far, in device pixels */
uniform vec4 uArea[${MAX_SITES}];
uniform float uSlide[${MAX_SITES}];

float pool(vec2 p, vec2 at, float reach) {
  vec2 d = p - at;
  return exp(-0.5 * dot(d, d) / (reach * reach));
}
float spot(vec2 p) {
  vec2 d = (p - uSpot.xy) / max(uSpot.zw, 1.0);
  return exp(-0.7 * dot(d, d)) * uFocus;
}
float light(vec2 p) {
  float free = max(pool(p, uLight.xy, uLight.z), uTrail.z * pool(p, uTrail.xy, uLight.z));
  return max(free * mix(1.0, 0.62, uFocus), spot(p));
}
/* everything runs out before the hero does, so there is no edge to see */
float fade(vec2 p) {
  vec2 size = uRes / uDpr;
  return smoothstep(0.0, 1.0, (size.y - p.y) / (size.y * ${FADE.toFixed(2)}));
}
/* a version of the shop comes in from the top, softly */
float within(vec2 p, vec4 b) { return p.x >= b.x && p.y >= b.y && p.x < b.z && p.y < b.w ? 1.0 : 0.0; }
float there(vec2 p) { return smoothstep(0.0, 1.0, uShow * 1.6 - 0.6 * p.y * uDpr / uRes.y); }

void main() {
  vec2 p = here(), mid;
  ivec2 inner;
  ivec2 c = cellAt(mid, inner);
  bool blank = false;
  for (int i = 0; i < ${MAX_SITES}; i++) {
    vec4 a = uArea[i];
    vec2 q = vec2(c);
    if (q.x < a.x || q.y < a.y || q.x >= a.z || q.y >= a.w) continue;
    float x = q.x * uCellPx.x + float(inner.x) - uSlide[i];
    float k = floor(x / uCellPx.x);
    inner.x = int(x - k * uCellPx.x);
    mid.x += ((k - q.x) * uCellPx.x + uSlide[i]) / uDpr;
    c.x = int(k);
    blank = k < a.x || k >= a.z;
    break;
  }
  vec2 size = uRes / uDpr;
  float quiet = calm(p, uCell * vec2(16.0, 8.0));
  float ends = fade(p);

  /* the light itself, barely there; softer toward the sides and the top as well */
  float rim = smoothstep(0.0, size.x * 0.07, min(p.x, size.x - p.x)) * smoothstep(-size.y * 0.04, size.y * 0.10, p.y);
  vec3 col = BG + vec3(0.90, 0.94, 1.0) * 0.038 * light(p) * mix(0.45, 1.0, quiet) * ends * rim * uIn;
  float shut = 1.0 - within(p, uLens) * uOpen.x;
  float press = within(p, uKey) * uPress * shut;
  col = mix(col, vec3(0.78, 0.78, 0.77), press);

  if (c.x >= 0 && c.y >= 0 && c.x < int(uDim.x) && c.y < int(uDim.y)) {
    uvec4 cell = texelFetch(uGrid, c, 0);
    float clear = calm(mid, uCell * vec2(3.0, 2.0)) * uIn * there(mid);
    if (cell.r > 0u && !blank) {
      float L = light(mid);
      /* 31: what stands around a broken word, such as the frame of its button */
      uint tag = cell.b & 31u;
      vec4 part = tag == 31u ? vec4(0.0, 0.0, 0.36, 0.0) : uPart[int(tag)];
      bool large = (cell.b & 32u) > 0u;
      float g = float(cell.r);
      float strength = float(cell.g) / 255.0;
      float a = strength * mix(${DARK.toFixed(3)}, ${LIT.toFixed(3)}, smoothstep(0.0, 0.8, L));
      a *= mix(1.0, 0.8 + 0.2 * smoothstep(0.1, 0.6, spot(mid)), uFocus);
      a = max(a, min(1.0, strength * part.z));
      vec3 ink = mix(vec3(0.72, 0.73, 0.75), vec3(0.94, 0.94, 0.95), smoothstep(0.0, 0.6, max(L, part.z)));
      ink = mix(ink, GOLD, part.x);
      ink = mix(ink, BLUE, part.y);
      ink = mix(ink, BG, press);
      ivec2 quarter = ivec2(int((cell.b >> 6u) & 1u), int(cell.b >> 7u));
      float mark = large ? glyphLarge(g, inner, quarter) : glyph(g, inner);
      col = mix(col, ink, mark * a * clear * shut * (1.0 - part.w) * mix(fade(mid), 1.0, max(max(part.x, part.y), smoothstep(0.6, 1.0, part.z))));
    }
  }

  if (uOpen.y > 0.0 && shut < 1.0) {
    vec2 q = floor(vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) - uType.xy);
    vec2 k = floor(q / uType.zw);
    if (k.x >= 0.0 && k.y >= 0.0 && k.x < uLines.x && k.y < uLines.y) {
      uvec4 cell = texelFetch(uCode, ivec2(k), 0);
      float mark = texelFetch(uText, ivec2(int(cell.r) * int(uType.z), 0) + ivec2(q - k * uType.zw), 0).r;
      vec3 ink = cell.b == 1u ? GOLD : cell.b == 2u ? BLUE : vec3(0.94, 0.94, 0.95);
      /* it comes up from the left, the way it is read */
      col = mix(col, ink, mark * float(cell.g) / 255.0 * smoothstep(0.0, 1.0, uOpen.y * 1.6 - 0.6 * k.x / uLines.x));
    }
  }
  outColor = finish(col, smoothstep(0.0, 0.3, ends));
}`;

const rand = (a: number, b: number, c: number) => {
  const s = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return s - Math.floor(s);
};
const clamp = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** plain: nothing is known yet */
type Beat = "plain" | "found" | "fixing" | "fixed";
const INK: Record<Beat, string> = {
  plain: "#c9c9c7",
  found: "#edc26b",
  fixing: "#edc26b",
  fixed: "#5fb4e3",
};
/** What the outline and the note show. The note belongs beside `by`, and goes along with an outline that moves. */
type View = {
  box: Px;
  by: Px;
  note: Site["note"];
  along: boolean;
  beat: Beat;
  words: string;
};

const blend = (a: Px, b: Px, k: number): Px => ({
  x: mix(a.x, b.x, k),
  y: mix(a.y, b.y, k),
  w: mix(a.w, b.w, k),
  h: mix(a.h, b.h, k),
});
/** An outline opens where it will be, then to the sides, so on its way it never crosses the text. */
const unfold = (a: Px, b: Px, k: number): Px => {
  const [first, then] = [smooth(0, 0.6, k), smooth(0.4, 1, k)];
  return {
    x: mix(a.x, b.x, then),
    y: mix(a.y, b.y, first),
    w: mix(a.w, b.w, then),
    h: mix(a.h, b.h, first),
  };
};

/** The state of a breakable part. It outlives the layout, so resizing never restarts it. */
type Life = { broken: boolean; fixedAt: number; key: string };
/** A part being worked on. */
type Job = { id: string; age: number };
/** The light on its way to a part. */
type Trip = { id: string; x: number; y: number; age: number; time: number };

/** The outline and the note of one job: real elements above the drawing. */
class Marker {
  private outline: HTMLElement;
  private note: HTMLElement;
  private words: HTMLElement;
  private last = new Map<string, string>();
  private shown = "";
  private near = "";
  private wide = 0;
  private spot = { x: 0, y: 0, w: 0, end: false };
  private from = { x: 0, end: 0 };
  private at = { x: 0, y: 0 };
  private seen = 1;

  private root: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    [this.outline, this.note] = [...root.children] as [
      HTMLElement,
      HTMLElement,
    ];
    this.words = this.note.querySelector("[data-words]") as HTMLElement;
  }
  /** Only touches the page when something has really changed. */
  private style(
    el: HTMLElement,
    name: "opacity" | "transform" | "width" | "height" | "color",
    value: string,
  ) {
    const key = `${el === this.root ? "r" : el === this.note ? "n" : "o"}${name}`;
    if (this.last.get(key) === value) return;
    this.last.set(key, value);
    el.style[name] = value;
  }
  hide() {
    this.style(this.root, "opacity", "0");
    this.reset();
  }
  /** Measure again after a change of layout. */
  reset() {
    this.shown = "";
    this.near = "";
  }
  show(
    s: Stage,
    { box, by, note, along, beat, words }: View,
    snap: number,
    alpha: number,
    ease: number,
  ) {
    const x = Math.max(4, box.x);
    const { y, h } = box;
    const w = Math.min(s.w - 4, box.x + box.w) - x;
    const fresh = !this.shown;
    const key = `${beat}:${words}`;
    const near = `${by.x}:${by.y}:${by.w}`;
    if (key !== this.shown || near !== this.near) {
      if (key !== this.shown) {
        this.shown = key;
        this.words.textContent = words;
        this.root.dataset.beat = beat;
        this.style(this.root, "color", INK[beat]);
        this.wide = this.note.offsetWidth;
      }
      // an outline that moves keeps the note where it was first put
      if (!along || near !== this.near) {
        const left = Math.max(4, by.x);
        const around = {
          x: left,
          y: by.y,
          w: Math.min(s.w - 4, by.x + by.w) - left,
          h: by.h,
        };
        this.spot = placeNote(
          s,
          around,
          this.wide,
          this.note.offsetHeight,
          note,
        );
        this.from = { x, end: x + w };
      }
      this.near = near;
    }
    const gone = !along
      ? 0
      : this.spot.end
        ? x + w - this.from.end
        : x - this.from.x;
    const to = {
      x: Math.min(
        s.w - 8 - this.wide,
        (this.spot.end ? this.spot.x + this.spot.w - this.wide : this.spot.x) +
          gone,
      ),
      y: this.spot.y,
    };
    // a short way it moves, a longer one it comes up in its new place
    const far = Math.hypot(to.x - this.at.x, to.y - this.at.y) > 70;
    if (far && !fresh && !along) this.seen = 0;
    this.seen = fresh ? 1 : this.seen + (1 - this.seen) * ease;
    const k = fresh || along || far ? 1 : ease;
    this.at.x += (to.x - this.at.x) * k;
    this.at.y += (to.y - this.at.y) * k;
    this.style(this.root, "opacity", alpha.toFixed(3));
    // snaps on from slightly too large
    const grow = (1 - snap) * 7;
    this.style(
      this.outline,
      "transform",
      `translate3d(${(x - grow).toFixed(1)}px, ${(y - grow).toFixed(1)}px, 0)`,
    );
    this.style(this.outline, "width", `${(w + grow * 2).toFixed(1)}px`);
    this.style(this.outline, "height", `${(h + grow * 2).toFixed(1)}px`);
    this.style(this.outline, "opacity", snap.toFixed(3));
    this.style(
      this.note,
      "opacity",
      this.seen > 0.99 ? "1" : this.seen.toFixed(2),
    );
    this.style(
      this.note,
      "transform",
      `translate3d(${this.at.x.toFixed(1)}px, ${(this.at.y + (1 - snap) * 5).toFixed(1)}px, 0)`,
    );
  }
}

function sweep(markers: Marker[]): Scene {
  let screen: Screen = {
    data: new Uint8Array(0),
    sites: [],
    cell: { w: 8, h: 17 },
  };
  /** For each part, the characters that differ, numbered in reading order. -1 where nothing changes. */
  let turns: { at: Int16Array; from: Int16Array; count: number }[] = [];
  const lives = new Map<string, Life>();
  const life = (id: string) => lives.get(id) as Life;
  let job: Job | null = null;
  /** The last one, while its outline lets go. */
  let old: { id: string; alpha: number } | null = null;
  let typed = "";
  let trip: Trip | null = null;
  /** Seconds since the last note let go with nothing left to fix. */
  let rest = 0;
  /** The change to the next version, while it goes on. */
  let change: { age: number; done: boolean } | null = null;
  let version = 0;
  /** The next version, worked out while the light stands still. */
  let ready: ReturnType<typeof arrange> | null = null;
  let size = { w: 0, h: 0 };
  const at = { x: NaN, y: 0 };
  const trail = { x: NaN, y: 0 };
  const focus = { x: 0, y: 0, w: 1, h: 1, a: 0 };

  const find = (id?: string) => screen.sites.findIndex((b) => b.id === id);
  const plays = (id: string) => find(id) >= 0 && !screen.sites[find(id)]!.idle;
  const px = (s: Stage, b: Site["boxes"][number]): Px => ({
    x: s.ox + b.c * s.cw - 7,
    y: b.r * s.ch - 5,
    w: b.w * s.cw + 14,
    h: b.h * s.ch + 9,
  });
  const center = (b: Px) => ({
    x: b.x + b.w / 2,
    y: b.y + b.h / 2,
    w: b.w - 14,
    h: b.h - 9,
  });
  /** Not every version of the shop, and not every size, has the same parts. */
  const enroll = () =>
    screen.sites.forEach(
      (b) =>
        lives.has(b.id) ||
        lives.set(b.id, { broken: true, fixedAt: -99, key: "" }),
    );
  /** How far the repair is, 0 to 1. Behind a window it happens at once, and is there when that closes. */
  const done = (b: Site, age: number) => {
    const { fix, fixed } = PLANS[b.id]!;
    return b.code ? (age >= fixed ? 1 : 0) : clamp((age - fix) / (fixed - fix));
  };
  /** How far the outline has settled into its fixed shape, 0 to 1. Text that gets shorter moves with it. */
  const settle = (b: Site, age: number) => {
    const { fix, fixed } = PLANS[b.id]!;
    if (b.boxes.length > 2) return done(b, age);
    // closes in as the last characters drop away
    return smooth(mix(fix, fixed, 0.52), fixed + 0.2, age);
  };
  /** How far the window is open. */
  const opened = (b: Site, age: number) => {
    const { open, close } = PLANS[b.id]!;
    return !b.lens || !open || !close
      ? 0
      : smooth(open, open + OPENS, age) *
          (1 - smooth(close, close + OPENS, age));
  };
  /** No other note may cover the name, once it is there. */
  const around = (s: Stage, b: Site): Stage => {
    const name =
      b.id === "greeting" ? undefined : screen.sites[find("greeting")];
    if (!name) return s;
    const { x, y, w, h } = px(s, name.boxes[name.boxes.length - 1]!);
    // the gap that notes keep to the text is more than enough here
    return {
      ...s,
      ink: [...s.ink, { x: x + 9, y: y + 9, w: w - 18, h: h - 16 }],
    };
  };
  const look = (s: Stage, b: Site, age: number): View => {
    const { open = 0, fix, fixed, close = 0 } = PLANS[b.id]!;
    const boxes = b.boxes.map((o) => px(s, o));
    const k = opened(b, age);
    const beat: Beat = age < fix ? "found" : age < fixed ? "fixing" : "fixed";
    const words =
      beat === "found" ? b.problem : beat === "fixing" ? "Draft fix" : "Fixed";
    if (!b.lens || !b.code) {
      const last = boxes.length - 1;
      const step = settle(b, age) * last;
      // above or below every place it passes through
      const y = Math.min(...boxes.map((o) => o.y));
      const by = {
        ...boxes[0]!,
        y,
        h: Math.max(...boxes.map((o) => o.y + o.h)) - y,
      };
      return {
        box: blend(boxes[Math.floor(step)]!, boxes[Math.ceil(step)]!, step % 1),
        by,
        note: b.note,
        along: true,
        beat,
        words,
      };
    }
    const inside = age >= open && age < close + OPENS * 0.4;
    const by = inside ? b.lens : boxes[0]!;
    if (inside && beat === "found")
      return {
        box: unfold(boxes[b.id === "pay" ? 1 : 0]!, b.lens, k),
        by,
        note: "up",
        along: false,
        beat,
        words: b.code.why,
      };
    if (b.id !== "pay" || inside)
      return {
        box: unfold(boxes[0]!, b.lens, k),
        by,
        note: inside ? "up" : b.note,
        along: false,
        beat,
        words,
      };
    // where there is no room beside the charges, the note stays above the button
    const beside = boxes[1]!.x > 200 && boxes[1]!.y > boxes[0]!.y;
    // pressed: the outline goes from the button to what it did
    if (age < open) {
      const two = age >= TWO;
      return {
        box: blend(boxes[0]!, boxes[1]!, smooth(TWO, TWO + 0.4, age)),
        by: two && beside ? boxes[1]! : boxes[0]!,
        note: b.note,
        along: false,
        beat: two ? "found" : "plain",
        words: two ? b.problem : "Lux presses Pay",
      };
    }
    const sure = age >= SURE;
    return {
      box: blend(
        unfold(boxes[0]!, b.lens, k),
        boxes[2]!,
        smooth(SURE, SURE + 0.4, age),
      ),
      by: sure && beside ? boxes[2]! : boxes[0]!,
      note: b.note,
      along: false,
      beat: sure ? "fixed" : "plain",
      words: sure ? "Charged once" : "Lux presses Pay again",
    };
  };
  /** The two lines, as characters with a strength and a color: 0 plain, 1 gold, 2 blue. */
  const type = (o: Snippet, p: number, beat: number) => {
    const cols = Math.max(...o.lines.map((l) => l.length), o.good.length);
    const cells = new Uint8Array(cols * 2 * 4);
    o.lines.forEach((line, r) => {
      const wrong = r === o.bad;
      for (let c = 0; c < cols; c++) {
        // from left to right: wrong, scrambled for a moment, right
        const ahead = wrong ? p * (cols + 4) - c : 0;
        const right = ahead >= 4;
        let ch = (right ? o.good : line)[c] ?? " ";
        if (
          wrong &&
          !right &&
          ahead > 0 &&
          line[c] !== o.good[c] &&
          (o.good[c] ?? line[c]) !== " "
        )
          ch = NOISE[Math.floor(rand(c, r, beat) * NOISE.length)]!;
        cells.set(
          [code(ch), wrong ? 255 : 175, wrong ? (right ? 2 : 1) : 0, 0],
          (r * cols + c) * 4,
        );
      }
    });
    return { cells, cols };
  };
  const go = (s: Stage, id: string) => {
    const to = center(px(s, screen.sites[find(id)]!.boxes[0]!));
    // the first one is close by, so the story starts at once
    if (Number.isNaN(at.x))
      Object.assign(at, { x: to.x - 330 * s.u, y: to.y + 60 * s.u });
    const far = Math.hypot(to.x - at.x, to.y - at.y) / s.u;
    trip = {
      id,
      x: at.x,
      y: at.y,
      age: 0,
      time: Math.min(1.15, 0.55 + far / 1500),
    };
  };
  const letGo = () => {
    if (!job) return;
    old = { id: job.id, alpha: 1 };
    markers.reverse();
    job = null;
  };

  /** Lays the shop out and works out which characters each repair has to replace. */
  const arrange = (s: Stage, v: number) => {
    const fresh = compose(s, v);
    const order = fresh.sites.map((b) => {
      if (!b.steps.length)
        return { at: new Int16Array(0), from: new Int16Array(0), count: 0 };
      const [a, z] = [b.steps[0], b.steps[b.steps.length - 1]];
      const count = b.w * b.h;
      const from = new Int16Array(count);
      const changing = new Set<number>();
      for (let n = 0; n < count; n++) {
        // the column a large character starts in
        const tag = a![n * 4 + 2]! & 32 ? a![n * 4 + 2] : z![n * 4 + 2];
        from[n] = (n % b.w) - (tag! & 32 ? (tag! >> 6) & 1 : 0);
        if (a![n * 4] !== z![n * 4] || a![n * 4 + 2] !== z![n * 4 + 2])
          changing.add(from[n]!);
      }
      // in reading order, then what is left over at the end, from the back
      let end = -1;
      for (let n = 0; n < count; n++)
        if (z![n * 4] && z![n * 4 + 2]! & 31) end = Math.max(end, from[n]!);
      const list = [...changing].sort((x, y) =>
        x > end && y > end ? y - x : x - y,
      );
      const ids = Int16Array.from(from, (c, n) =>
        a![n * 4] !== z![n * 4] || a![n * 4 + 2] !== z![n * 4 + 2]
          ? list.indexOf(c)
          : -1,
      );
      return { at: ids, from, count: list.length };
    });
    return { fresh, order };
  };

  /** Writes a part into the grid as it looks right now. */
  const write = (
    b: Site,
    i: number,
    s: Stage,
    time: number,
    still: boolean,
  ) => {
    if (!b.steps.length) return false;
    const l = life(b.id);
    const age = job?.id === b.id ? job.age : -1;
    const film = b.steps.length > 2;
    const p = age < 0 ? (l.broken && !b.idle ? 0 : 1) : done(b, age);
    const beat = Math.floor(time * 17);
    const shaking =
      !still && !film && age >= 0 && (age < 0.4 || (p > 0 && p < 1));
    const key = shaking
      ? `${beat}:${p.toFixed(2)}`
      : film
        ? `${Math.round(p * (b.steps.length - 1))}:${p === 1}`
        : `${p}`;
    if (key === l.key) return false;
    l.key = key;
    const turn = turns[i];
    const last = b.steps.length - 1;
    const wrong = film ? b.steps[Math.round(p * last)] : b.steps[0];
    const right = film ? wrong : b.steps[last];
    for (let n = 0; n < b.w * b.h; n++) {
      const r = b.r + Math.floor(n / b.w);
      const c = b.c + (n % b.w);
      if (r >= s.rows || c < 0 || c >= s.cols) continue;
      // each character in turn: wrong, then scrambled for a moment, then right
      const j = turn!.at[n];
      const ahead = p * (turn!.count + 3) - j!;
      const settled = film ? p === 1 : j! < 0 ? p === 1 : ahead >= 3;
      const from = settled ? right : wrong;
      let [g, level, tag] = from!.subarray(n * 4, n * 4 + 3);
      if (
        shaking &&
        j! >= 0 &&
        !settled &&
        (ahead > 0 ||
          (p === 0 && rand(turn!.from[n]!, 3, beat) < 0.6 * (1 - age / 0.4)))
      ) {
        if (!g) [g, level, tag] = right!.subarray(n * 4, n * 4 + 3);
        // the four quarters of a large character stay together
        const row = r - ((tag! >> 7) & 1);
        if (g)
          g = code(
            NOISE[
              Math.floor(rand(turn!.from[n]!, row, beat + 5) * NOISE.length)
            ]!,
          );
      }
      const part = tag! & 31 ? i * 2 + (settled ? 2 : 1) : 31;
      const m = r * s.cols + c;
      screen.data.set([g!, level!, g ? (tag! & 224) | part : 0, 0], m * 4);
    }
    return true;
  };

  return {
    fragment: FRAGMENT,
    glyphs: GLYPHS,
    layout(s) {
      // the light keeps its place in the window
      if (size.w) {
        for (const o of [at, trail, ...(trip ? [trip] : [])]) {
          o.x *= s.w / size.w;
          o.y *= s.h / size.h;
        }
      }
      size = { w: s.w, h: s.h };
      typed = "";
      const { fresh, order } = arrange(s, version);
      screen = fresh;
      turns = order;
      ready = null;
      enroll();
      for (const l of lives.values()) l.key = "";
      if (job && !plays(job.id)) job = null;
      if (trip && !plays(trip.id)) trip = null;
      old = null;
      markers.forEach((m) => m.reset());
      screen.sites.forEach((b, i) => write(b, i, s, 0, true));
      return screen.data;
    },
    frame(s, { t, dt, reduced, set, upload, uploadCode }) {
      let changed = false;

      // ---- what is being worked on
      if (reduced) {
        // a still: the line that charged twice above the one that does not, and the one charge
        for (const b of screen.sites) life(b.id).broken = false;
        const b = screen.sites[find("pay")] ?? screen.sites[0];
        if (b?.lens)
          markers[0]!.show(
            around(s, b),
            {
              box: b.lens,
              by: b.lens,
              note: "up",
              along: false,
              beat: "fixed",
              words: "Charged twice, now once",
            },
            1,
            1,
            1,
          );
        else if (b) markers[0]!.show(s, look(s, b, PLANS[b.id]!.end), 1, 1, 1);
        else markers[0]!.hide();
        Object.assign(
          at,
          b ? center(px(s, b.boxes[0]!)) : { x: s.w / 2, y: s.nav + 120 * s.u },
        );
      } else {
        if (job) {
          job.age += dt;
          const { fixed, end } = PLANS[job.id]!;
          if (
            job.age > (job.id === "pay" ? SURE : fixed) &&
            life(job.id).broken
          )
            Object.assign(life(job.id), { broken: false, fixedAt: t });
          if (job.age > end) letGo();
        }
        if (change) {
          change.age += dt;
          if (!change.done && change.age >= DOWN) {
            change.done = true;
            version++;
            const { fresh, order } = ready ?? arrange(s, version);
            ready = null;
            turns = order;
            screen.data.set(fresh.data);
            screen = { ...fresh, data: screen.data };
            enroll();
            for (const l of lives.values())
              Object.assign(l, { broken: true, fixedAt: -99, key: "" });
            changed = true;
          }
          if (change.age >= DOWN + UP) change = null;
        }
        if (!trip && (!job || job.age > PLANS[job.id]!.end - EARLY)) {
          const id = ORDER.find((o) => plays(o) && life(o).broken);
          const first = ORDER.find(plays);
          rest = id || job ? 0 : rest + dt;
          if (rest > 0) ready ??= arrange(s, version + 1);
          if (id) go(s, id);
          else if (first && rest > HOLD) {
            // the light is on its way to the first problem of the next version while that comes up
            change = { age: 0, done: false };
            go(s, first);
            trip!.time = Math.max(trip!.time, DOWN + UP * 0.6);
          }
        }
        if (trip) {
          trip.age += dt;
          if (trip.age >= trip.time) {
            letGo();
            job = { id: trip.id, age: 0 };
            trip = null;
          }
        }
      }
      const { sites } = screen;

      // ---- the light
      const now = job && sites[find(job.id)];
      const view = now && look(s, now, job!.age);
      const target = view && !trip ? center(view.box) : null;
      if (trip) {
        // straight there
        const to = center(px(s, sites[find(trip.id)]!.boxes[0]!));
        const k = smooth(0, 1, trip.age / trip.time);
        Object.assign(at, { x: mix(trip.x, to.x, k), y: mix(trip.y, to.y, k) });
      } else if (target && !reduced) {
        const k = 1 - Math.exp(-dt * 7);
        at.x += (target.x - at.x) * k;
        at.y += (target.y - at.y) * k;
      }
      if (Number.isNaN(at.x))
        Object.assign(at, { x: s.w / 2, y: s.nav + 120 * s.u });
      if (reduced || Number.isNaN(trail.x)) Object.assign(trail, at);
      const lag = 1 - Math.exp(-dt * 6);
      trail.x += (at.x - trail.x) * lag;
      trail.y += (at.y - trail.y) * lag;
      if (target)
        Object.assign(focus, {
          x: target.x,
          y: target.y,
          w: target.w / 2 + 150 * s.u,
          h: target.h / 2 + 125 * s.u,
        });
      focus.a +=
        ((target ? 1 : 0) - focus.a) *
        (reduced ? 1 : 1 - Math.exp(-dt * (target ? 9 : 5)));

      // ---- outline and note
      if (!reduced) {
        const ease = 1 - Math.exp(-dt * 13);
        if (job && now && view)
          markers[0]!.show(
            around(s, now),
            view,
            1 - (1 - clamp(job.age / 0.24)) ** 3,
            1,
            ease,
          );
        else markers[0]!.hide();
        const gone = old && sites[find(old.id)];
        if (old && gone) {
          old.alpha -= dt / LETGO;
          if (old.alpha > 0)
            markers[1]!.show(
              around(s, gone),
              look(s, gone, PLANS[old.id]!.end),
              1,
              old.alpha,
              1,
            );
          else old = null;
        }
        if (!old) markers[1]!.hide();
      }

      // ---- the window on the code
      const still = reduced ? sites[find("pay")] : undefined;
      const behind = still ?? now;
      const k = still ? 1 : now ? opened(now, job!.age) : 0;
      set("uOpen", smooth(0, 0.5, k), smooth(0.35, 1, k));
      if (behind?.lens && behind.code && k > 0) {
        const { lens, code: o } = behind;
        const { fix, fixed } = PLANS[behind.id]!;
        const p = still ? 0 : clamp((job!.age - fix) / (fixed - fix));
        const beat = p > 0 && p < 1 ? Math.floor(t * 17) : 0;
        const key = `${o.why}:${p.toFixed(3)}:${beat}`;
        if (key !== typed) {
          typed = key;
          const { cells, cols } = type(o, p, beat);
          if (still) {
            // both versions of the line, one above the other
            const pair = [
              type(
                { ...o, lines: [`-${o.lines[o.bad].slice(1)}`, ""], bad: 0 },
                0,
                0,
              ),
              type(
                { ...o, lines: ["", ""], bad: 0, good: `+${o.good.slice(1)}` },
                1,
                0,
              ),
            ];
            cells.fill(0);
            pair.forEach((l, r) =>
              cells.set(
                l.cells.subarray(0, Math.min(l.cols, cols) * 4),
                r * cols * 4,
              ),
            );
          }
          uploadCode(
            cells,
            cols,
            2,
            Math.round(screen.cell.w * s.dpr),
            Math.round(screen.cell.h * s.dpr),
          );
          set("uLines", cols, 2);
        }
        const b = still ? lens : view!.box;
        // the shop stays where the outline only passes over it on the way here
        set(
          "uLens",
          Math.max(b.x, lens.x),
          Math.max(b.y, lens.y),
          Math.min(b.x + b.w, lens.x + lens.w),
          Math.min(b.y + b.h, lens.y + lens.h),
        );
        set(
          "uType",
          Math.round((lens.x + PAD.x) * s.dpr),
          Math.round((lens.y + PAD.y) * s.dpr),
          Math.round(screen.cell.w * s.dpr),
          Math.round(screen.cell.h * s.dpr),
        );
      }

      // ---- Pay: the press, and what it charged
      const pay = sites[find("pay")];
      const paid = job?.id === "pay" && !reduced ? job.age : -1;
      const push = (from: number) =>
        smooth(from, from + 0.09, paid) *
        (1 - smooth(from + 0.2, from + 0.5, paid));
      set("uPress", paid < 0 ? 0 : 0.85 * Math.max(push(PRESS), push(AGAIN)));
      if (pay) {
        const b = pay.boxes[0];
        set(
          "uKey",
          s.ox + b!.c * s.cw + s.cw * 0.5,
          b!.r * s.ch + s.ch * 0.5,
          s.ox + (b!.c + b!.w - 0.5) * s.cw,
          (b!.r + b!.h - 0.5) * s.ch,
        );
        const { close = 0 } = PLANS.pay!;
        const undone = 1 - smooth(close, close + OPENS, paid);
        const broken = life("pay").broken || pay.idle;
        const first =
          paid < 0
            ? broken
              ? 0
              : 1
            : smooth(ONE, ONE + 0.2, paid) * undone +
              smooth(ONCE, ONCE + 0.2, paid);
        const second = paid < 0 ? 0 : smooth(TWO, TWO + 0.2, paid) * undone;
        const good = reduced
          ? 1
          : paid >= 0
            ? smooth(SURE, SURE + 0.2, paid)
            : 1 - smooth(1, 3.5, t - life("pay").fixedAt);
        set(
          `uPart[${CHARGES[0]}]`,
          0,
          good,
          paid < 0 ? mix(0.3, 1, good) : 1,
          1 - first,
        );
        set(`uPart[${CHARGES[1]}]`, 1, 0, 1, 1 - second);
      }

      for (let i = 0; i < MAX_SITES; i++) {
        const o = sites[i]?.slide;
        set(
          `uArea[${i}]`,
          ...(o ? [o.c, o.r, o.c + o.w, o.r + o.h] : [0, 0, 0, 0]),
        );
        if (!o) continue;
        const k =
          job?.id === sites[i]!.id
            ? settle(sites[i]!, job.age)
            : life(sites[i]!.id).broken
              ? 0
              : 1;
        set(`uSlide[${i}]`, Math.round(mix(o.from, o.to, k) * s.cw * s.dpr));
      }
      set("uPart[0]", 0, 0, 0, 0);
      sites.forEach((b, i) => {
        const l = life(b.id);
        const age = job?.id === b.id ? job.age : -1;
        changed = write(b, i, s, t, reduced) || changed;
        if (b.id === "pay") {
          // the button itself is fine, so it takes no color
          set(`uPart[${i * 2 + 1}]`, 0, 0, age >= 0 || reduced ? 1 : 0.42, 0);
          return;
        }
        const gold = smooth(0, 0.18, age);
        const blue = reduced
          ? 0
          : age >= 0
            ? 1
            : l.broken || b.idle
              ? 0
              : 1 - smooth(1, 3.5, t - l.fixedAt);
        // what is broken can be seen before the light gets there
        set(`uPart[${i * 2 + 1}]`, gold, 0, mix(0.5, 1, gold), 0);
        set(`uPart[${i * 2 + 2}]`, 0, blue, mix(0.3, 1, blue), 0);
      });

      if (changed) upload();
      set("uLight", at.x, at.y, s.u * 290);
      set("uTrail", trail.x, trail.y, 0.5);
      set("uSpot", focus.x, focus.y, focus.w, focus.h);
      set("uFocus", focus.a);
      set(
        "uShow",
        !change
          ? 1
          : change.done
            ? smooth(DOWN, DOWN + UP, change.age)
            : 1 - smooth(0, DOWN, change.age),
      );
      set("uIn", reduced ? 1 : smooth(0, 0.7, t));
    },
  };
}

const CORNERS = [
  "left-0 top-0 border-l-2 border-t-2",
  "right-0 top-0 border-r-2 border-t-2",
  "bottom-0 left-0 border-b-2 border-l-2",
  "bottom-0 right-0 border-b-2 border-r-2",
];

export function LightSweep() {
  const host = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!host.current || !marks.current) return;
    const markers = [...marks.current.children].map(
      (el) => new Marker(el as HTMLElement),
    );
    const stop = mountAscii(host.current, reduced, sweep(markers));
    return () => {
      stop();
      markers.forEach((m) => m.hide());
    };
  }, [reduced]);
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 select-none overflow-hidden"
    >
      <div ref={host} className="absolute inset-0" />
      <div ref={marks}>
        {[0, 1].map((i) => (
          <div
            key={i}
            className="group absolute inset-0 text-[#edc26b] opacity-0"
          >
            <div className="absolute left-0 top-0 border border-current/35 bg-current/[0.05]">
              {CORNERS.map((c) => (
                <span
                  key={c}
                  className={`absolute -m-[2px] size-[11px] border-current ${c}`}
                />
              ))}
            </div>
            <div className="absolute left-0 top-0 flex h-[28px] items-center gap-[7px] whitespace-nowrap rounded-[7px] border border-[#303030] bg-[#161616] pl-[9px] pr-[11px] font-ui text-[13px] font-medium leading-none text-[#f0f0ee]">
              <span className="flex size-[12px] items-center justify-center text-[#edc26b] group-data-[beat=fixed]:text-[#5fb4e3] group-data-[beat=plain]:text-[#c9c9c7]">
                <span className="hidden size-[7px] rounded-full bg-current group-data-[beat=found]:block group-data-[beat=plain]:block" />
                <span className="spin hidden size-[11px] rounded-full border-[1.5px] border-current border-r-transparent group-data-[beat=fixing]:block" />
                <svg
                  viewBox="0 0 12 12"
                  className="hidden size-[12px] group-data-[beat=fixed]:block"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M1.8 6.6 4.8 9.4 10.2 3" />
                </svg>
              </span>
              <span data-words="" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
