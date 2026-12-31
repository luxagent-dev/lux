import { BUGS, HEALTHY, SHORT_BUGS } from "./content/hero-code.ts";

/*
 * The flight over the code behind the headline: what is written where, and what every moment of it
 * looks like. The code lies flat on the ground, in columns that repeat for ever, and the view moves
 * over it in a straight line at one speed. Lux's pointer goes from one bug to the next and drags down
 * through the lines that are wrong. Each line is right once the tip has left it, and nothing else on
 * the ground ever changes.
 * code-gl.ts draws it.
 *
 * On the ground, x goes to the right and rows come toward the viewer. A length there is close to a
 * pixel at the bottom of a 1440 x 900 window.
 */

/** A word on a line: its text, its column, how bright it is, and whether the fix changes it. */
export type Word = { text: string; at: number; shade: Shade; changed: boolean };
type Shade = 0 | 1 | 2 | 3;
type Line = Word[];
type Ground = Line[][];
type Block = { bug: number; column: number; row: number; length: number };
/** One drag of the pointer, from the first line of a fix down through the last. */
type Drag = {
  bug: number;
  column: number;
  /** The first line, and how many there are. */
  row: number;
  size: number;
  /** When it starts, how long it takes, and how far ahead the first line is then. */
  start: number;
  takes: number;
  ahead: number;
  /** Where the tip stops, in characters. */
  to: number;
  /** Where the selection begins, and where it ends in each line, in the old version and in the new one. */
  left: number;
  ends: Part[];
};

export type Flight = {
  columns: number;
  rows: number;
  /** How wide a character is. */
  charWidth: number;
  before: Ground;
  after: Ground;
  blocks: Block[];
  /** In the order the pointer makes them. */
  drags: Drag[];
  /** What the view is centered on. */
  middle: number;
  /** How far one lap is, how fast it goes, and how many seconds that takes. */
  lap: number;
  speed: number;
  seconds: number;
};

/** The view. `depth` / distance is how many pixels below the horizon a row is, and `spread` is how wide things get on the way down. */
export type View = {
  width: number;
  depth: number;
  spread: number;
  unit: number;
  /** The width of the pointer, before it grows a little on the way to the viewer. */
  pointer: number;
};

/** Lux's pointer is drawn this wide. */
export const POINTER = { width: 30 } as const;
export const COLUMN = 512;
export const ROW = 2048 / 52;
export const PAD = 8;
/** Characters in a line at most. */
export const LINE = 48;
/** How fast the clock of the whole scene runs: the flight, the pointer, the fixes and the light. */
export const PACE = 1.2;
/** How far the flight goes in a second of that clock, on a wide screen and on a phone. */
const SPEED = { wide: 189.63, phone: 226.1 } as const;
/** A line this far ahead is out of the picture, and counts as the one that comes up a lap later. */
export const PASSED = 60;
const KEYWORDS = new Set(
  "export async await suspend fun val function const return if else for of in new throw try catch class def from import and or not func var let guard struct final some range nil null public synchronized boolean void true false set CREATE TABLE VIEW FUNCTION RETURNS AS SELECT FROM WHERE AND UPDATE SET ORDER BY GROUP LIMIT FOR SKIP LOCKED RETURNING LANGUAGE IS NOT NULL PRIMARY KEY REFERENCES DEFAULT DESC".split(
    " ",
  ),
);
const WORDS = /(?:\/\/|\/\*|--(?= )|#(?= )).*|"[^"]*"|\w+|[^\w\s]/g;
const COMMENT = /^(?:\/\/|\/\*|-- |# )/;
const PATH = /^(?:\/\/|#|--|\/\*) [\w/]+\.\w+/;

/** `parts` are the characters that a fix changes. */
function read(line: string, parts: Part[] = []): Line {
  return [...line.matchAll(WORDS)].map(({ 0: text, index }) => ({
    text,
    at: index,
    changed: parts.some(
      ([from, to]) => index < to && index + text.length > from,
    ),
    shade: COMMENT.test(text)
      ? PATH.test(line)
        ? 3
        : 2
      : KEYWORDS.has(text)
        ? 1
        : /^[\w"]/.test(text)
          ? 3
          : 0,
  }));
}

/** Both versions of a file, line by line, and the lines from the first that a fix changes to the last. */
export function versions(source: string) {
  const old: string[] = [];
  const fixed: string[] = [];
  for (const line of source.trim().split("\n")) {
    const sign = /^[<>]/.exec(line)?.[0] ?? "";
    if (sign !== ">") old.push(line.slice(sign.length));
    if (sign !== "<") fixed.push(line.slice(sign.length));
  }
  const differs = (line: string, i: number) => line !== fixed[i];
  const first = old.findIndex(differs);
  const size = old.findLastIndex(differs) - first + 1;
  return { old, fixed, first, size };
}
type Versions = ReturnType<typeof versions>;

/** From one character to another. */
type Part = readonly [number, number];
const indent = (line: string) => line.search(/\S|$/);

/**
 * What is different between two versions of a line, in whole words. A line that moves in or out is all
 * different, and so is one that keeps less than half of its letters.
 */
export function partsOf(old: string, fixed: string): [Part[], Part[]] {
  if (old === fixed) return [[], []];
  const whole = (line: string): Part[] =>
    line ? [[indent(line), line.length]] : [];
  if (!old || !fixed || indent(old) !== indent(fixed))
    return [whole(old), whole(fixed)];
  const words = (line: string) => [...line.matchAll(/\w+|[^\w\s]+/g)];
  const a = words(old);
  const b = words(fixed);
  // how many letters the rest of both lines has in common, from each pair of words
  const same = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      same[i]![j] =
        a[i]![0] === b[j]![0]
          ? a[i]![0].length + same[i + 1]![j + 1]!
          : Math.max(same[i + 1]![j]!, same[i]![j + 1]!);
  const letters = Math.min(
    ...[old, fixed].map((line) => line.replace(/\s/g, "").length),
  );
  if (same[0]![0]! < letters / 2) return [whole(old), whole(fixed)];
  const wrong: Part[] = [];
  const right: Part[] = [];
  const add = (parts: Part[], { 0: text, index }: RegExpExecArray) =>
    void parts.push([index, index + text.length]);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length)
    if (a[i] && b[j] && a[i]![0] === b[j]![0]) {
      i++;
      j++;
    } else if (!b[j] || (a[i] && same[i + 1]![j]! >= same[i]![j + 1]!))
      add(wrong, a[i++]!);
    else add(right, b[j++]!);
  return [wrong, right];
}

const healthy = HEALTHY.map((source) => source.trim().split("\n")).sort(
  (a, b) => b.length - a.length,
);
const mod = (n: number, by: number) => ((n % by) + by) % by;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (from: number, to: number, t: number) => {
  const x = Math.min(1, Math.max(0, (t - from) / (to - from)));
  return x * x * (3 - 2 * x);
};
type Place = {
  bug: number;
  file: Versions;
  column: number;
  row: number;
  /** How far ahead its first wrong line is when Lux starts on it. */
  ahead: number;
};

/** Puts the bugs where they go and fills the rest with healthy code, a different piece each time while there are enough. */
function lay(columns: number, rows: number, places: Place[]) {
  const empty = () =>
    Array.from({ length: columns }, () =>
      Array.from({ length: rows }, (): Line | null => null),
    );
  const before = empty();
  const after = empty();
  for (const { file, column, row } of places)
    file.old.forEach((line, down) => {
      const at = (row + down) % rows;
      const fixed = file.fixed[down]!;
      const [wrong, right] = partsOf(line, fixed);
      before[column]![at] = read(line, wrong);
      after[column]![at] = read(fixed, right);
    });
  // a blank line around each file
  for (const { file, column, row } of places)
    for (const r of [mod(row - 1, rows), (row + file.old.length) % rows]) {
      before[column]![r] ??= [];
      after[column]![r] ??= [];
    }
  const used = Array.from({ length: columns }, () => new Set<string[]>());
  const times = (piece: string[]) =>
    used.filter((set) => set.has(piece)).length;
  const middle = columns >> 1;
  // the middle first: that is where people look
  const order = [...Array(columns).keys()].sort(
    (a, b) => Math.abs(a - middle) - Math.abs(b - middle) || b - a,
  );
  for (const column of order) {
    const here = before[column]!;
    const first = Math.max(
      0,
      here.findIndex((line) => line !== null),
    );
    for (let i = 0; i < rows;) {
      const row = (first + i) % rows;
      let room = 0;
      while (i + room < rows && here[(row + room) % rows] === null) room++;
      if (!room) {
        i++;
        continue;
      }
      const fits = room < rows ? room : room - 1;
      const misfit = (piece: string[]) =>
        fits < 20 ? fits - piece.length : -piece.length;
      const piece = healthy
        .filter((p) => p.length <= fits && !used[column]!.has(p))
        .sort((a, b) => times(a) - times(b) || misfit(a) - misfit(b))[0];
      if (piece) used[column]!.add(piece);
      const lines = piece ? [...piece, ""].slice(0, room) : [""];
      lines.forEach((line, j) => {
        here[(row + j) % rows] = after[column]![(row + j) % rows] = read(line);
      });
      i += lines.length;
    }
  }
  return { before: before as Ground, after: after as Ground };
}

/**
 * Where the files with a bug turn up on a wide screen: the column, 2 and 3 being in the middle, and how
 * far ahead the first wrong line is when Lux gets there. The more lines, the farther, so that the last
 * one is still well in the picture.
 */
const SPOTS = [
  [2, 870],
  [3, 870],
  [2, 800],
  [3, 800],
  [2, 680],
  [3, 870],
] as const;
/** Seconds from one bug to the next, and between two files of the same one. */
const WAY = 1.35;
const NEAR = 1.05;

/** Seconds the pointer takes for a fix. A phone has less room for it. */
const takesOf = (size: number, phone = false) =>
  phone ? 0.3 + 0.17 * size : 0.4 + 0.21 * size;

const filesOf = (bugs: string[][]) =>
  bugs.flatMap((files, bug) =>
    files.map((source) => ({ bug, file: versions(source) })),
  );

function wide(charWidth: number): Flight {
  const files = filesOf(BUGS);
  let end = 0;
  const starts = files.map(({ bug, file }, i) => {
    const start = end;
    end += takesOf(file.size) + (files[i + 1]?.bug === bug ? NEAR : WAY);
    return start;
  });
  const rows = Math.round((end * SPEED.wide) / ROW);
  const places = files.map(({ bug, file }, i): Place => {
    const [column, ahead] = SPOTS[i]!;
    const first = Math.floor((-ahead - starts[i]! * SPEED.wide) / ROW);
    return { bug, file, column, row: mod(first - file.first, rows), ahead };
  });
  return finish(5, rows, SPEED.wide, places, charWidth, COLUMN * 2.5 + 220);
}

/** On a phone one column fills the screen, so every bug is in it, and healthy code is on both sides. */
function narrow(charWidth: number): Flight {
  const files = filesOf(SHORT_BUGS);
  const GAP = 3;
  const rows = files.reduce((sum, { file }) => sum + file.old.length + GAP, 0);
  let row = 0;
  // one right behind the other, and each fix ends well in the picture
  const places = files.map(({ bug, file }, i): Place => {
    const { size } = file;
    const ahead = 425 + size * ROW + takesOf(size, true) * SPEED.phone;
    row = i
      ? mod(row - GAP - file.old.length, rows)
      : mod(-Math.ceil(ahead / ROW) - file.first, rows);
    return { bug, file, column: 1, row, ahead };
  });
  return finish(3, rows, SPEED.phone, places, charWidth, COLUMN * 1.5 - 12);
}

function finish(
  columns: number,
  rows: number,
  speed: number,
  places: Place[],
  charWidth: number,
  middle: number,
): Flight {
  const { before, after } = lay(columns, rows, places);
  const lap = rows * ROW;
  const drags = places.map(({ bug, file, column, row, ahead }): Drag => {
    const { old, fixed, first, size } = file;
    const top = (row + first) % rows;
    const start = mod(-top * ROW - ahead, lap) / speed;
    const lines = Array.from({ length: size }, (_, k) => [
      old[first + k]!,
      fixed[first + k]!,
    ]);
    const left = Math.min(...lines.flat().filter(Boolean).map(indent));
    // a little past the end of the text, as in every editor
    const ends = lines.map(([was, is]): Part => [
      Math.max(left, was!.length) + 0.6,
      Math.max(left, is!.length) + 0.6,
    ]);
    const longest = Math.max(...ends.flat());
    return {
      bug,
      column,
      row: top,
      size,
      start,
      takes: takesOf(size, speed === SPEED.phone),
      ahead,
      to: left + (longest - left) * 0.7,
      left,
      ends,
    };
  });
  return {
    columns,
    rows,
    charWidth,
    before,
    after,
    blocks: places.map(({ bug, column, row, file }) => ({
      bug,
      column,
      row,
      length: file.old.length,
    })),
    drags,
    middle,
    lap,
    speed,
    seconds: lap / speed,
  };
}

export const planFlight = (phone: boolean, charWidth: number) =>
  phone ? narrow(charWidth) : wide(charWidth);

/** Below 1024px a phone's flight, and the wide one from there. */
export function viewOf(phone: boolean, width: number, height: number): View {
  if (phone) {
    const unit = Math.min(1.25, Math.max(0.8, width / 390));
    return {
      width,
      depth: 139000 * unit,
      spread: 1 / 330,
      unit,
      pointer: 21 * unit,
    };
  }
  const unit = Math.min(width / 1440, height / 900);
  return {
    width,
    depth: 105000 * unit,
    spread: 1 / 225,
    unit,
    pointer: 28 * unit,
  };
}

/** How far ahead a row is. One that has passed is a lap further. */
const aheadOf = (row: number, travelled: number, lap: number) =>
  mod(-row * ROW - travelled - PASSED, lap) + PASSED;

/** How far ahead and back the light reaches on the ground, and how far to the sides. */
const DEEP = 230;
const WIDE = 265;
/** The first picture is a moment before the pointer starts on the first bug. */
const EARLY = 0.5;
/** For a still picture: most of the way down the first bug, so both colors are in it. */
export const stillOf = ({ drags }: Flight) =>
  EARLY + drags[0]!.start + drags[0]!.takes * 0.68;

/** How far up the pointer swings on its way from each fix to the next. */
const SWINGS = [80, 150, 100, 80, 80, 130];

/** How far it goes out to the sides there, which rounds its turns. */
const ROUND = 60;

/** After `z` seconds: how many lines down the tip is from the top of the first one, and at which character. */
const dragAt = ({ size, takes, left, to }: Drag, z: number) => {
  // The first lines are far away, so the tip goes over them faster.
  const u = (z / takes) * (1.3 - 0.3 * (z / takes));
  return { down: size * u, at: left + (to - left) * u };
};

export type Moment = {
  /**
   * For each column and row: whether the line is new, 0 or 1, and from where to where it is
   * selected, from the left of the column.
   */
  lines: Float32Array<ArrayBuffer>;
  /** How strong the selection is. */
  held: number;
  /** How far the flight is within a lap. */
  travelled: number;
  /**
   * The light, in pixels like the pointer, and centered on its tip: how far it reaches to the sides
   * and up and down, and how far it has turned from gold to blue.
   */
  light: { x: number; y: number; wide: number; tall: number; turned: number };
  /**
   * The tip, in pixels from the left of the picture and from the horizon, how wide the pointer is,
   * and how close it is to the ground: 1 while it touches a line.
   */
  pointer: { x: number; y: number; size: number; near: number };
};

export function momentOf(flight: Flight, view: View, seconds: number): Moment {
  const { columns, rows, charWidth, drags, lap, speed, middle } = flight;
  const t = mod(seconds - EARLY, flight.seconds);
  const travelled = t * speed;
  const now = mod(
    drags.findLastIndex(({ start }) => t >= start),
    drags.length,
  );
  const last = drags[now]!;
  const next = drags[(now + 1) % drags.length]!;
  const z = mod(t - last.start, flight.seconds);

  const lines = new Float32Array(columns * rows * 4);
  for (const drag of drags)
    for (let k = 0; k < drag.size; k++) {
      const row = (drag.row + k) % rows;
      const cell = (row * columns + drag.column) * 4;
      const age = (drag.ahead - k * ROW - aheadOf(row, travelled, lap)) / speed;
      // a line is new as soon as the tip has left it
      const { down, at } =
        age < drag.takes
          ? dragAt(drag, Math.max(0, age))
          : { down: drag.size, at: drag.to };
      lines[cell] = down >= k + 1 ? 1 : 0;
      if (drag !== last || down <= k) continue;
      const [was, is] = drag.ends[k]!;
      lines[cell + 1] = PAD + drag.left * charWidth;
      lines[cell + 2] =
        PAD + (down < k + 1 ? Math.min(at, was) : is) * charWidth;
    }

  /** The tip in its drag, `z` seconds after it began. It moves with the ground. */
  const on = (drag: Drag, z: number) => {
    const { down, at } = dragAt(drag, z);
    const x = drag.column * COLUMN + PAD + at * charWidth;
    const y = view.depth / (drag.ahead - down * ROW - z * speed);
    return [view.width / 2 + (x - middle) * y * view.spread, y] as const;
  };
  const way = mod(next.start - last.start, flight.seconds) - last.takes;
  const s = Math.max(0, (z - last.takes) / way);
  // From the end of one drag to the start of the next in one curve, which has the speed of both at
  // its ends. It swings up or down on the way, so it turns in a loop and never stands still.
  const glide = (i: 0 | 1) => {
    const [from, leaves] = motion((dt) => on(last, last.takes + dt)[i]);
    const [to, arrives] = motion((dt) => on(next, dt)[i]);
    return (
      mix(from, to, s * s * (3 - 2 * s)) +
      way * s * (1 - s) * ((1 - s) * leaves - s * arrives)
    );
  };
  const loop = 16 * s * s * (1 - s) * (1 - s) * view.unit;
  const [x, y] = s
    ? [
        glide(0) + loop * (1 - 2 * s) * Math.min(ROUND, view.width * 0.11),
        glide(1) - loop * SWINGS[now]!,
      ]
    : on(last, z);
  // An ellipse on the screen, as wide and as tall as a circle on the ground is around the tip. A real
  // circle there would lean toward the viewer, and its middle would not be where the pointer is.
  const wide = WIDE * y * view.spread;
  const tall = Math.min((DEEP * y * y) / view.depth, wide * 0.6);
  return {
    lines,
    held: 1 - ease(0, 0.2, z - last.takes),
    travelled,
    light: {
      x,
      y,
      wide,
      tall,
      turned: ease(0.2, 1, z / last.takes) * (1 - ease(0.35, 0.95, s)),
    },
    pointer: {
      x,
      y,
      size: view.pointer * (0.8 + y / (660 * view.unit)),
      near: 1 - ease(0, 0.3, s) * (1 - ease(0.7, 1, s)),
    },
  };
}

/** Where something is, and how fast it moves. */
function motion(at: (dt: number) => number) {
  const h = 1e-3;
  return [at(0), (at(h) - at(-h)) / (2 * h)] as const;
}
