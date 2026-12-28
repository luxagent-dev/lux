// Failure cases: a record that joins the demo's sample data moves the numbers of
// the older ones, so a saved link opens something else; a run that finds the
// same bugs again says that it found none.
import test from "node:test";
import assert from "node:assert/strict";

Object.assign(globalThis, { window: globalThis });
const { createDb } = await import("../app/demo/demo-store.ts");
const { seed } = await import("../app/demo/demo-seed.ts");
const { newRun, startScript } = await import("../app/demo/demo-runs.ts");

// The numbers from before the sample repository joined.
const PINS = [
  ["1", "Storefront"],
  ["2", "Docs"],
  ["3", "Account"],
  ["4", "Checkout"],
  ["5", "Docs site"],
  ["6", "Account settings"],
  ["2d", "Display name reverts after a reload"],
  ["6b", "Time zone change is lost after a reload"],
  ["ba", "Save stays disabled after an invalid email is corrected"],
  ["f8", "Email updates turn back on when the name changes"],
  ["18f", "Checkout fails for returning customers"],
  ["1bb", "Webhook guide links to a missing page"],
  ["1c0", "Search can’t find the rate limits page"],
  ["1dd", "Checkout fails for returning customers"],
  ["9", "Account settings"],
  ["e6", "Account settings"],
  ["1f0", "Checkout"],
] as const;

const sample = () => {
  const db = createDb();
  seed(db);
  return db;
};

test("old links to the demo open the same records", () => {
  const db = sample();
  const names = new Map<string, string>([
    ...db.projects.map((item) => [item.id, item.name] as const),
    ...db.agents.map((item) => [item.id, item.name] as const),
    ...db.runs.map((item) => [item.id, item.snapshot.agent.name] as const),
    ...db.findings.map((item) => [item.id, item.title] as const),
  ]);
  for (const [number, name] of PINS)
    assert.equal(
      names.get(`d3000000-0000-4000-8000-${number.padStart(12, "0")}`),
      name,
      number,
    );
  assert.equal(names.size, new Set(names.keys()).size);
});

test("a repeated investigation finds the same bugs", (t) => {
  const db = sample();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = db.agents.find((item) => item.name === "acme/storefront")!;
  const run = newRun(db, agent);
  let finished = false;
  startScript(db, run, {
    changed: () => {},
    completed: () => {
      finished = true;
    },
  });
  for (let step = 0; step < 200 && !finished; step++)
    t.mock.timers.tick(10_000);
  assert(finished);
  const found = db.findings.filter((item) => item.runId === run.id);
  assert(found.length && found.every((item) => item.status === "duplicate"));
  assert.equal(run.stopReason, "Finished reading the code.");
});
