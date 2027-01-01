// Failure cases: a record that joins the demo's sample data moves the numbers of
// the older ones, so a saved link opens something else; the numbers depend on the
// visitor's date or time zone, or on a demo that was made before; a run that
// finds the same bugs again says that it found none.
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

const records = (db: ReturnType<typeof sample>) => [
  ...db.projects.map((item) => [item.id, item.name] as const),
  ...db.agents.map((item) => [item.id, item.name] as const),
  ...db.runs.map((item) => [item.id, item.snapshot.agent.name] as const),
  ...db.findings.map((item) => [item.id, item.title] as const),
];

test("the numbers are the same everywhere, on any day, every time", (t) => {
  const first = records(sample());
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  t.mock.timers.enable({ apis: ["Date"] });
  for (const place of [
    "UTC",
    "Asia/Kolkata",
    "America/Los_Angeles",
    "Pacific/Kiritimati",
  ]) {
    process.env.TZ = place;
    for (const date of [
      "2026-12-28T12:27:04Z",
      "2026-12-31T23:59:59Z",
      "2027-01-01T00:00:00Z",
      "2027-02-28T18:30:00Z",
      "2027-03-14T10:00:00Z",
      "2028-02-29T05:00:00Z",
    ]) {
      t.mock.timers.setTime(Date.parse(date));
      assert.deepEqual(records(sample()), first, `${place} ${date}`);
    }
  }
});

test("old links to the demo open the same records", () => {
  const db = sample();
  const names = new Map<string, string>(records(db));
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

test("the demo leaves bulk model changes to the workspace API", async () => {
  const { createServer } = await import("../app/demo/demo-server.ts");
  const db = sample();
  const before = structuredClone([db.launchDefaults, db.agents]);
  const server = createServer(db, () => assert.fail("Unexpected save"));
  await assert.rejects(
    server.handle(
      "PATCH",
      new URL("https://lux.example/api/account/launch-defaults"),
      {
        model: "gpt-6-luna",
        applyToExistingAgents: true,
      },
    ),
    /isn’t available in the demo/,
  );
  assert.deepEqual([db.launchDefaults, db.agents], before);
});

test("connecting GitHub from empty Agents returns to the repository choice", async () => {
  const { createServer } = await import("../app/demo/demo-server.ts");
  const db = createDb();
  db.agents.length = 0;
  const server = createServer(db, () => {});
  assert.deepEqual(
    server.connect(
      new URL(
        "https://lux.example/api/integrations/github/start?returnTo=repositories-agents",
      ),
    ),
    { search: "?github=repositories", hash: "agents" },
  );
});

test("a profile edit is saved in the demo", async () => {
  const { createServer } = await import("../app/demo/demo-server.ts");
  let saved = 0;
  const server = createServer(sample(), () => saved++);
  const profile = { name: "Maya Chen", photo: null };
  await server.handle(
    "PUT",
    new URL("https://lux.example/api/workspace/profile"),
    profile,
  );
  const reply = await server.handle(
    "GET",
    new URL("https://lux.example/api/workspaces"),
    undefined,
  );
  assert(reply.kind === "json");
  assert.deepEqual((reply.body as { profile?: unknown }).profile, profile);
  assert.equal(saved, 1);
});
test("the demo returns to Automatic fixes for an existing record", async () => {
  const { createServer } = await import("../app/demo/demo-server.ts");
  const db = sample();
  const server = createServer(db, () => {});
  const url = new URL("https://lux.example/api/integrations/github/start");
  for (const kind of ["agent", "finding", "project"] as const) {
    const id = db[`${kind}s`][0]!.id;
    url.search = new URLSearchParams({
      fixesFrom: kind,
      fixesId: id,
    }).toString();
    assert.deepEqual(
      server.connect(url),
      kind === "project"
        ? {
            search: "?github=fixes&fixProjectId=" + id,
            hash: "workspace/general",
          }
        : { search: "?github=fixes", hash: kind + "/" + id },
    );
  }
  url.searchParams.set("fixesId", crypto.randomUUID());
  assert.deepEqual(server.connect(url), { search: "", hash: "agents" });
});
