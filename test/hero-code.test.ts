// Failures: a line of the hero's code runs into the next column; a fix has more
// or fewer lines than what it replaces, so code around it moves; a bug is missing
// or two overlap; the flight changes its speed; the pointer leaves the screen,
// jumps, stands still, or loses its light; a line changes or is selected that the
// pointer is not on; something wrong is passed; or a lap doesn't join the next.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COLUMN,
  LINE,
  momentOf,
  partsOf,
  PACE,
  PASSED,
  planFlight,
  ROW,
  versions,
  viewOf,
} from "../app/homepage/code-flight.ts";
import {
  BUGS,
  HEALTHY,
  SHORT_BUGS,
} from "../app/homepage/content/hero-code.ts";

const CHARACTER = 10.475;
const SCREENS = [
  { phone: false, width: 1440, height: 900 },
  { phone: false, width: 1024, height: 768 },
  { phone: false, width: 2560, height: 1080 },
  { phone: true, width: 390, height: 844 },
  { phone: true, width: 320, height: 640 },
  { phone: true, width: 820, height: 1180 },
];

test("every line fits its column, and a fix has as many lines as what it replaces", () => {
  assert.equal(SHORT_BUGS.length, BUGS.length);
  for (const source of [...BUGS.flat(), ...SHORT_BUGS.flat(), ...HEALTHY]) {
    const { old, fixed } = versions(source);
    assert.equal(old.length, fixed.length, source);
    for (const line of [...old, ...fixed]) assert.ok(line.length <= LINE, line);
  }
  for (const source of [...BUGS, ...SHORT_BUGS].flat()) {
    const { old, fixed, first, size } = versions(source);
    assert.ok(size > 0);
    old.forEach((line, i) => {
      if (i < first || i >= first + size) assert.equal(line, fixed[i]);
    });
    // the pointer starts and stops on a line that changes
    assert.notEqual(old[first], fixed[first]);
    assert.notEqual(old[first + size - 1], fixed[first + size - 1]);
  }
});

test("no two bugs share a line", () => {
  for (const phone of [false, true]) {
    const { blocks, rows, before, after } = planFlight(phone, CHARACTER);
    const taken = blocks.flatMap(({ column, row, length }) =>
      Array.from({ length }, (_, i) => `${column}:${(row + i) % rows}`),
    );
    assert.equal(new Set(taken).size, taken.length);
    assert.equal(new Set(blocks.map(({ bug }) => bug)).size, BUGS.length);
    // Healthy code is the same before and after.
    before.forEach((lines, column) =>
      lines.forEach((line, row) => {
        if (!taken.includes(`${column}:${row}`))
          assert.deepEqual(line, after[column]![row]);
      }),
    );
  }
});

test("what differs is marked in whole words, and a line that moves in is all different", () => {
  for (const [old, fixed, wrong, right] of [
    [
      "  a = card.price",
      "  a = order.total()",
      "a = card.price",
      "a = order.total()",
    ],
    [
      "  a = note.replacing(b)",
      "  a = note.merging(b)",
      "replacing",
      "merging",
    ],
    ["  save(note)", "  await save(note)", "", "await"],
    ["  save(note)", "    save(note)", "save(note)", "save(note)"],
    ["", "  await sleep(1)", "", "await sleep(1)"],
    ["  return", "  return", "", ""],
  ] as const) {
    const [before, after] = partsOf(old, fixed);
    const text = (line: string, parts: typeof before) =>
      parts.map((part) => line.slice(...part)).join(" ");
    assert.equal(text(old, before), wrong, old);
    assert.equal(text(fixed, after), right, fixed);
  }
});

test("the pointer goes to each file with a bug once, and has time to get there", () => {
  for (const phone of [false, true]) {
    const { drags, seconds } = planFlight(phone, CHARACTER);
    assert.deepEqual(
      drags.map(({ bug }) => bug),
      BUGS.flatMap((files, bug) => files.map(() => bug)),
    );
    drags.forEach(({ start, takes }, i) => {
      const next = drags[i + 1]?.start ?? drags[0]!.start + seconds;
      assert.ok(next > start + takes + 0.5 && next < start + takes + 1.9);
    });
  }
});

test("the flight never changes its speed, and a lap joins the next", () => {
  for (const { phone, width, height } of SCREENS) {
    const flight = planFlight(phone, CHARACTER);
    const view = viewOf(phone, width, height);
    const at = (t: number) => momentOf(flight, view, t);
    // On screen, with the pace of the clock.
    const [ground, loop] = phone ? [271.3, 10.3] : [227.6, 13.8];
    assert.ok(Math.abs(flight.speed * PACE - ground) < 0.1);
    assert.ok(Math.abs(flight.seconds / PACE - loop) < 0.1);
    for (let t = 0; t < flight.seconds; t += 0.05) {
      const step = at(t + 0.01).travelled - at(t).travelled;
      const went = (step + flight.lap) % flight.lap;
      assert.ok(Math.abs(went - flight.speed * 0.01) < 1e-6);
    }
    const first = at(1);
    const next = at(1 + flight.seconds);
    assert.ok(Math.abs(first.pointer.x - next.pointer.x) < 1e-3);
    assert.ok(Math.abs(first.pointer.y - next.pointer.y) < 1e-3);
    first.lines.forEach((n, i) =>
      assert.ok(Math.abs(n - next.lines[i]!) < 1e-3),
    );
  }
});

test("the pointer is always in motion, on screen, and has the light on its tip", () => {
  for (const { phone, width, height } of SCREENS) {
    const flight = planFlight(phone, CHARACTER);
    const view = viewOf(phone, width, height);
    // What the page leaves for the drawing: see .hero-floor in landing.css.
    const floor = phone
      ? Math.max(384, height - 428)
      : height - 375 * view.unit;
    let { pointer: last } = momentOf(flight, view, -PACE / 60);
    for (let t = 0; t < flight.seconds; t += PACE / 60) {
      const { pointer, light } = momentOf(flight, view, t);
      const name = `${width}px at ${t.toFixed(2)}s`;
      assert.ok(pointer.x > 0 && pointer.x < width - 12, `${name}: across`);
      // The buttons reach a little below the horizon.
      assert.ok(pointer.y > 56 * view.unit, `${name}: over the buttons`);
      assert.ok(pointer.y < floor - 12, `${name}: down`);
      assert.deepEqual([light.x, light.y], [pointer.x, pointer.y]);
      const step = Math.hypot(pointer.x - last.x, pointer.y - last.y);
      assert.ok(step < width * 0.04, `${name}: it jumps ${step}px`);
      assert.ok(step > 0.8 * view.unit, `${name}: it stands still`);
      last = pointer;
    }
  }
});

test("a line only changes while the tip is on it, and nothing wrong is passed", () => {
  for (const { phone, width, height } of SCREENS) {
    const flight = planFlight(phone, CHARACTER);
    const { rows, columns, lap, middle, drags } = flight;
    const view = viewOf(phone, width, height);
    const aheadOf = (row: number, travelled: number) =>
      ((((-row * ROW - travelled - PASSED) % lap) + lap) % lap) + PASSED;
    const wrong = new Map(
      drags.flatMap((drag) =>
        Array.from({ length: drag.size }, (_, k) => [
          ((drag.row + k) % rows) * columns + drag.column,
          drag,
        ]),
      ),
    );
    let last = momentOf(flight, view, -PACE / 60);
    for (let t = 0; t < flight.seconds; t += PACE / 60) {
      const now = momentOf(flight, view, t);
      const name = `${width}px at ${t.toFixed(2)}s`;
      const { x, y } = now.pointer;
      const tip = middle + (x - width / 2) / (y * view.spread);
      for (let cell = 0; cell < rows * columns; cell++) {
        const [fresh, from, to] = now.lines.subarray(cell * 4, cell * 4 + 3);
        const ahead = aheadOf(Math.floor(cell / columns), now.travelled);
        const down = (ahead - view.depth / y) / ROW;
        if (!wrong.has(cell)) {
          assert.deepEqual([fresh, from, to], [0, 0, 0], name);
          continue;
        }
        if (ahead < 280) assert.equal(fresh, 1, `${name}: a bug is left`);
        // The tip has not reached it, or has left it, but for the way of one frame.
        const before = last.lines[cell * 4]!;
        // out of the picture it becomes the line that comes up a lap later
        if (fresh !== before && ahead < lap)
          assert.ok(down >= 1 && down < 1.2, `${name}: it changes at ${down}`);
        if (to! > from! && now.held > 0.999) {
          assert.ok(down > -0.01, `${name}: it is selected too early`);
          const place = (cell % columns) * COLUMN + to!;
          if (down < 0.99) assert.ok(place < tip + 0.1, name);
        }
      }
      last = now;
    }
  }
});
