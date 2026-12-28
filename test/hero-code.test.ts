// Failures: a line of the hero's code runs into the next column; a fix has more
// or fewer lines than the bug, so the code around it jumps; on a wide screen or
// a phone, a bug is missing, two overlap, or Lux doesn't get to each one once in
// a lap; the pointer or a line it is fixing leaves the screen; or the old text is
// back after its fix.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BEAT,
  LAP,
  LINE,
  momentOf,
  PER_LINE,
  planFlight,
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

test("every line fits its column, and a fix is as long as its bug", () => {
  assert.equal(SHORT_BUGS.length, BUGS.length);
  for (const source of [...BUGS, ...SHORT_BUGS, ...HEALTHY])
    for (const file of source.split("\n====\n")) {
      const { old, fixed } = versions(file);
      assert.equal(old.length, fixed.length, file);
      for (const line of [...old, ...fixed])
        assert.ok(line.length <= LINE, line);
    }
  for (const file of BUGS.concat(SHORT_BUGS).flatMap((b) =>
    b.split("\n====\n"),
  ))
    assert.notDeepEqual(versions(file).old, versions(file).fixed);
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

test("the pointer and the fixes stay on screen for the whole lap", () => {
  for (const { phone, width, height } of SCREENS) {
    const flight = planFlight(phone, CHARACTER);
    const view = viewOf(phone, width, height);
    // What the page leaves for the drawing: see .hero-floor in landing.css.
    const floor = phone ? 384 : height - 505 * view.unit;
    const fixed = new Set<number>();
    for (let t = 0; t < LAP; t += 1 / 30) {
      const { pointer, lines } = momentOf(flight, view, t);
      const name = `${width}px at ${t.toFixed(2)}s`;
      assert.ok(pointer.x > 0 && pointer.x < width - 12, `${name}: across`);
      assert.ok(pointer.y > 0 && pointer.y < floor - 12, `${name}: down`);
      for (let i = 0; i < lines.length; i += PER_LINE)
        if (lines[i + 3]! > 0) fixed.add(i);
    }
    const changes = flight.jobs
      .flat()
      .flatMap(({ edits }) => edits)
      .filter(({ to }) => to);
    assert.equal(fixed.size, changes.length, `${width}px: every fix is typed`);
  }
});

test("each bug takes one beat, and a lap ends where it began", () => {
  const flight = planFlight(false, CHARACTER);
  const view = viewOf(false, 1440, 900);
  assert.equal(LAP, BEAT * BUGS.length);
  assert.ok(Math.abs(flight.speed * LAP - flight.lap) < 1e-6);
  const first = momentOf(flight, view, 1);
  const next = momentOf(flight, view, 1 + LAP);
  assert.ok(Math.abs(first.pointer.x - next.pointer.x) < 1e-3);
  assert.ok(Math.abs(first.pointer.y - next.pointer.y) < 1e-3);
});
