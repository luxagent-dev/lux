import { BUGS, HEALTHY, SHORT_BUGS } from "./content/hero-code.ts";

/*
 * The flight over the code behind the headline: what is written where, and what every moment of it
 * looks like. The code lies flat on the ground, in columns that repeat for ever, and the view moves
 * over it in a straight line at one speed. Every BEAT seconds Lux's pointer reaches the next bug,
 * selects the bad lines, deletes them and types the fix. code-gl.ts draws it.
 *
 * On the ground, x goes to the right and rows come toward the viewer. A length there is close to a
 * pixel at the bottom of a 1440 x 900 window.
 */

/** A word on a line: its text, its column, how bright it is, and whether the fix changes its line. */
export type Word = { text: string; at: number; shade: Shade; changed: boolean };
type Shade = 0 | 1 | 2 | 3;
type Line = Word[];
type Ground = Line[][];
/** Lines that touch are selected and retyped together. `pick` is what the pointer drags over. */
type Edit = { column: number; row: number; down: number; from: Span; to: Span };
type Span = [number, number] | null;
type Pick = { row: number; down: number; x0: number; x1: number };
type Job = { edits: Edit[]; pick: Pick[] };
type Block = { bug: number; column: number; row: number; length: number };

export type Flight = {
  columns: number;
  rows: number;
  /** How wide a character is. */
  charWidth: number;
  before: Ground;
  after: Ground;
  blocks: Block[];
  jobs: Job[][];
  /** Where the light is for each bug: how far to the side, how far ahead, and how wide it shines. */
  lights: { x: number; ahead: number; wide: number }[];
  /** The line that joins the two halves of the first bug: where it starts, where it ends, and its row. */
  link: [number, number, number];
  /** What the view is centered on. */
  middle: number;
  /** How far one lap is, and how fast it goes. */
  lap: number;
  speed: number;
};

/** The view. `depth` / distance is how many pixels below the horizon a row is, and `spread` is how wide things get on the way down. */
export type View = {
  width: number;
  depth: number;
  spread: number;
  unit: number;
  /** The width of the pointer at its smallest. */
  pointer: number;
};

export const COLUMN = 512;
export const ROW = 2048 / 52;
export const PAD = 8;
/** Characters in a line at most. */
export const LINE = 48;
/** Seconds for each bug. */
export const BEAT = 1.8;
export const LAP = BEAT * BUGS.length;

const KEYWORDS = new Set(
  "export async await function const return if else for of in new throw try catch class def from import and or not func var let guard struct final some range nil null public synchronized boolean void true false set CREATE TABLE VIEW FUNCTION RETURNS AS SELECT FROM WHERE AND UPDATE SET ORDER BY GROUP LIMIT FOR SKIP LOCKED RETURNING LANGUAGE IS NOT NULL PRIMARY KEY REFERENCES DEFAULT DESC".split(
    " ",
  ),
);
const WORDS = /(?:\/\/|\/\*|--(?= )|#(?= )).*|"[^"]*"|\w+|[^\w\s]/g;
const COMMENT = /^(?:\/\/|\/\*|-- |# )/;
const PATH = /^(?:\/\/|#|--|\/\*) [\w/]+\.\w+/;

function read(line: string, changed = false): Line {
  return [...line.matchAll(WORDS)].map(({ 0: text, index }) => ({
    text,
    at: index,
    changed,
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

/** Both versions of a file, line by line. A line that ends up the same is not a change. */
export function versions(source: string) {
  const old: string[] = [];
  const fixed: string[] = [];
  for (const line of source.trim().split("\n")) {
    if (line[0] !== ">") old.push(line[0] === "<" ? line.slice(1) : line);
    if (line[0] !== "<") fixed.push(line[0] === ">" ? line.slice(1) : line);
  }
  return {
    old,
    fixed,
    before: old.map((line, i) => read(line, line !== fixed[i])),
    after: fixed.map((line, i) => read(line, line !== old[i])),
  };
}
type Versions = ReturnType<typeof versions>;

const healthy = HEALTHY.map((source) => source.trim().split("\n")).sort(
  (a, b) => b.length - a.length,
);
const mod = (n: number, by: number) => ((n % by) + by) % by;

type Place = { bug: number; file: Versions; column: number; row: number };

/** Puts the bugs where they go and fills the rest with healthy code, a different piece each time while there are enough. */
function lay(
  columns: number,
  rows: number,
  places: Place[],
  charWidth: number,
) {
  const empty = () =>
    Array.from({ length: columns }, () =>
      Array.from({ length: rows }, (): Line | null => null),
    );
  const before = empty();
  const after = empty();
  for (const { file, column, row } of places) {
    file.before.forEach((line, i) => {
      before[column]![(row + i) % rows] = line;
      after[column]![(row + i) % rows] = file.after[i]!;
    });
  }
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
  const span = (line: Line): Span =>
    line.length
      ? [line[0]!.at, line.at(-1)!.at + line.at(-1)!.text.length]
      : null;

  const jobs = BUGS.map((_, bug) => {
    const edits: Edit[] = places
      .filter((place) => place.bug === bug)
      .flatMap(({ file, column, row }) =>
        file.before.flatMap((line, down) =>
          file.old[down] === file.fixed[down]
            ? []
            : {
                column,
                row: (row + down) % rows,
                down,
                from: span(line),
                to: span(file.after[down]!),
              },
        ),
      )
      .sort((a, b) => a.down - b.down || a.column - b.column);
    const groups: Edit[][] = [];
    for (const edit of edits) {
      const last = groups.at(-1);
      if (
        last &&
        (edit.down - last.at(-1)!.down < 2 || !last.some((e) => e.from))
      )
        last.push(edit);
      else groups.push([edit]);
    }
    return groups.map((group): Job => {
      const pick: Pick[] = [];
      for (const { column, row, down, from } of group) {
        if (!from) continue;
        const left = column * COLUMN + PAD;
        const x0 = left + from[0] * charWidth - 3;
        const x1 = left + from[1] * charWidth + 3;
        const last = pick.at(-1);
        // side by side, two files are one selection
        if (last?.row === row) last.x1 = x1;
        else pick.push({ row, down, x0, x1 });
      }
      return { edits: group, pick };
    });
  });
  return { before: before as Ground, after: after as Ground, jobs };
}

/** Where each file turns up on a wide screen: its column, 2 being the middle, and how far ahead Lux is when it gets there. */
const SPOTS = [
  [
    [2, 590],
    [3, 590],
  ],
  [[1, 980]],
  [[4, 1030]],
  [[2, 630]],
  [[3, 520]],
  [[0, 1130]],
] as const;
const EDIT_ROW = 7;

function wide(charWidth: number): Flight {
  const columns = 5;
  const rows = 52;
  const lap = rows * ROW;
  const files = BUGS.map((bug) => bug.split("\n====\n").map(versions));
  const places = SPOTS.flatMap((spots, bug) =>
    spots.map(([column, ahead], i) => ({
      bug,
      file: files[bug]![i]!,
      column,
      row: mod(
        Math.round(-(ahead + (bug * lap) / BUGS.length) / ROW - EDIT_ROW),
        rows,
      ),
    })),
  );
  const charge = places[0]!;
  const pay = places[1]!;
  const price = charge.file.before[EDIT_ROW + 1]!.at(-1)!;
  const body = pay.file.before[EDIT_ROW + 1]![0]!;
  return {
    ...finish(columns, rows, places, charWidth),
    lights: SPOTS.map(([[column]], bug) => ({
      x: bug ? column * COLUMN + 215 : 3 * COLUMN - 20,
      ahead: aheadOf(places.find((place) => place.bug === bug)!.row, bug, rows),
      wide: bug ? 310 : 540,
    })),
    link: [
      2 * COLUMN + PAD + (price.at + price.text.length + 0.7) * charWidth,
      3 * COLUMN + PAD + (body.at - 0.6) * charWidth,
      (charge.row + EDIT_ROW + 1.5) % rows,
    ],
    middle: COLUMN * 2.5 + 135,
  };
}

/** On a phone one column fills the screen, so every bug is in it, and healthy code is on both sides. */
function narrow(charWidth: number): Flight {
  const columns = 3;
  const files = SHORT_BUGS.map(versions);
  const GAP = 1;
  const rows = files.reduce((sum, file) => sum + file.old.length + GAP, 0);
  /** How far ahead the first file ends when Lux gets there. The others follow right behind it. */
  const AHEAD = 530;
  let row = mod(Math.round(-AHEAD / ROW) - files[0]!.old.length, rows);
  const places = files.map((file, bug) => {
    if (bug) row = mod(row - GAP - file.old.length, rows);
    return { bug, file, column: 1, row };
  });
  const ground = finish(columns, rows, places, charWidth);
  return {
    ...ground,
    // From the nearest lines to the farthest. The other way, the flight would pass the last ones first.
    jobs: ground.jobs.map((job) => job.toReversed()),
    lights: places.map(({ bug, file, row: start }) => ({
      x: COLUMN * 1.5 - 30,
      ahead: aheadOf(start + file.old.length / 2 - EDIT_ROW, bug, rows),
      wide: 310,
    })),
    link: [0, 0, -1],
    middle: COLUMN * 1.5 - 12,
  };
}

const aheadOf = (row: number, bug: number, rows: number) =>
  mod(-(row + EDIT_ROW) * ROW - (bug * rows * ROW) / BUGS.length, rows * ROW);

function finish(
  columns: number,
  rows: number,
  places: Place[],
  charWidth: number,
) {
  return {
    columns,
    rows,
    charWidth,
    ...lay(columns, rows, places, charWidth),
    blocks: places.map(({ bug, column, row, file }) => ({
      bug,
      column,
      row,
      length: file.old.length,
    })),
    lap: rows * ROW,
    speed: (rows * ROW) / LAP,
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
      pointer: 22 * unit,
    };
  }
  const unit = Math.min(width / 1440, height / 900);
  return {
    width,
    depth: 105000 * unit,
    spread: 1 / 225,
    unit,
    pointer: 31 * unit,
  };
}

/** Seconds into a bug: when its first lines are selected, how long each group of lines takes, and the steps of one. */
const BEGIN = 0.06;
const EACH = 0.5;
const SELECT = 0.2;
const CUT = 0.27;
const TYPE = 0.31;
const TYPED = 0.55;
/** The first picture is a moment before the pointer starts on the first bug. */
const EARLY = 0.5;
/** For a still picture: the first bug, half selected. */
export const STILL = 0.68;

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (from: number, to: number, t: number) => {
  const x = Math.min(1, Math.max(0, (t - from) / (to - from)));
  return x * x * (3 - 2 * x);
};

/** Numbers for each line on the ground, in two groups of four. */
export const PER_LINE = 8;
export type Moment = {
  /**
   * For each column and row: seconds since Lux got to it, how far down its file it is, whether the old
   * text is still there, and how far the new text is typed; then the selection's start and end, the caret, and how much of its file one line is.
   */
  lines: Float32Array<ArrayBuffer>;
  /** How far the flight is, within a lap and in all. */
  travelled: number;
  far: number;
  light: { x: number; ahead: number; wide: number };
  /** Seconds since the first bug was reached. */
  link: number;
  /** In pixels, from the left of the picture and from the horizon. */
  pointer: { x: number; y: number; scale: number };
};

export function momentOf(flight: Flight, view: View, seconds: number): Moment {
  const { columns, rows, blocks, jobs, lights, lap, speed } = flight;
  const t = seconds + LAP - EARLY;
  const beat = Math.floor(t / BEAT);
  const v = t - beat * BEAT;
  const a = beat % BUGS.length;
  const b = (beat + 1) % BUGS.length;
  const leave = BEGIN + EACH * (jobs[a]!.length - 1) + TYPED + 0.03;
  const go = ease(leave, BEAT - 0.02, v);
  const travelled = (t * speed) % lap;
  /** Negative just before Lux gets there. */
  const since = (bug: number) => {
    const T = mod(t - bug * BEAT, LAP);
    return T > LAP - 0.4 ? T - LAP : T < 6 ? T : -9;
  };

  const lines = new Float32Array(columns * rows * PER_LINE);
  for (let i = 0; i < lines.length; i += PER_LINE)
    lines.set([-9, 0, 1, -1, 1, 0, -1e4, 0], i);
  const at = (column: number, row: number) =>
    (row * columns + column) * PER_LINE;
  for (const { bug, column, row, length } of blocks)
    for (let j = -1; j <= length; j++) {
      const cell = at(column, mod(row + j, rows));
      lines.set([since(bug), j / length], cell);
      lines[cell + 7] = 1 / length;
    }

  type Spot = [x: number, y: number];
  /** Where a place on the ground is on screen. */
  const spot = (x: number, row: number): Spot => {
    let ahead = mod(-row * ROW - travelled, lap);
    if (ahead > lap * 0.75) ahead -= lap;
    const y = view.depth / Math.max(240, ahead);
    return [view.width / 2 + (x - flight.middle) * y * view.spread, y];
  };
  const between = (p: Spot, q: Spot, n: number): Spot => [
    mix(p[0], q[0], n),
    mix(p[1], q[1], n),
  ];
  /** The pointer on a selection, `n` of the way through it. */
  const grab = ({ pick }: Job, n: number) => {
    const first = pick[0]!;
    const last = pick.at(-1)!;
    return spot(
      mix(first.x0, last.x1, n),
      first.row + 0.68 + (last.down - first.down) * n,
    );
  };

  let place = grab(jobs[a]![0]!, 0);
  let pressed = false;
  jobs[a]!.forEach((job, g) => {
    const z = v - BEGIN - g * EACH;
    const dragged = ease(0, SELECT, z);
    if (!g || z > 0) place = grab(job, dragged);
    else if (z > -0.16) place = between(place, grab(job, 0), ease(-0.16, 0, z));
    if (z > 0 && z < CUT) {
      pressed = z < SELECT;
      const first = job.pick[0]!;
      const last = job.pick.at(-1)!;
      const reached = (last.down - first.down) * dragged + 0.01;
      const x = mix(first.x0, last.x1, dragged);
      for (const { row, down, x0, x1 } of job.pick) {
        const j = down - first.down;
        if (j > reached) continue;
        const end =
          j < Math.floor(reached) ? x1 : Math.min(x1, Math.max(x0, x));
        for (const { column } of job.edits.filter((edit) => edit.row === row))
          lines.set([x0, end], at(column, row) + 4);
      }
    }
    // one caret for each file, which types its lines from top to bottom
    for (const column of new Set(job.edits.map((edit) => edit.column))) {
      const mine = job.edits.filter((edit) => edit.column === column);
      const size = (edit: Edit) => (edit.to ? edit.to[1] - edit.to[0] : 0);
      const all = mine.reduce((sum, edit) => sum + size(edit), 0);
      const typed = Math.min(1, Math.max(0, (z - TYPE) / (TYPED - TYPE)));
      let left = typed * all;
      let waiting = z > CUT && z < TYPED + 0.06;
      mine.forEach((edit, i) => {
        const got = Math.min(size(edit), Math.max(0, left));
        const x = PAD + ((edit.to?.[0] ?? 0) + got) * flight.charWidth;
        const cell = at(column, edit.row);
        lines.set([z < CUT ? 1 : 0, got > 0 ? x : -1], cell + 2);
        if (waiting && (left <= size(edit) || i === mine.length - 1)) {
          lines[cell + 6] = x + 2;
          waiting = false;
        }
        left -= size(edit);
      });
    }
  });
  if (go > 0) {
    place = between(place, grab(jobs[b]![0]!, 0), go);
    place[1] -= Math.sin(go * Math.PI) * 18 * view.unit;
  }
  const from = lights[a]!;
  const to = lights[b]!;
  return {
    lines,
    travelled,
    far: (t * speed) % (lap * 64),
    light: {
      x: mix(from.x, to.x, go),
      ahead: mix(from.ahead - v * speed, to.ahead - (v - BEAT) * speed, go),
      wide: mix(from.wide, to.wide, go),
    },
    link: since(0),
    pointer: {
      x: place[0],
      y: place[1],
      scale: (0.62 + place[1] / (330 * view.unit)) * (pressed ? 0.9 : 1),
    },
  };
}
