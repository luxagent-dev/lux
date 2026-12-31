// Failures: a report's quoted files are read one after another; too many are
// read at once; a file is read again for another finding; a quote that is not
// in its file, or a file that is gone, costs the other findings or their order;
// code is read for a finding that Lux does not save; when GitHub is down, Lux
// still asks for every file, or saves part of the report.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";

test("a code report reads its quoted files together", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "quoted-code-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(join(directory, "lux.sqlite"));
  const project = store.insert(
    "project",
    projectSchema.parse({ origin: "https://github.com/acme/shop" }),
  );
  const line = (name: string) => `export const ${name} = "a line in ${name}";`;
  const asked: string[] = [];
  let open = 0,
    most = 0,
    down = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    assert.equal(url.hostname, "raw.githubusercontent.com");
    const name = url.pathname.split("/").at(-1)!.replace(".ts", "");
    asked.push(name);
    most = Math.max(most, ++open);
    // The first files are the slowest.
    await new Promise((done) =>
      setTimeout(done, Math.max(5, 60 - asked.length * 5)),
    );
    open--;
    if (down) return new Response("", { status: 503 });
    return name === "gone"
      ? new Response("", { status: 404 })
      : new Response(`// ${name}\n${line(name)}\n`);
  });
  const quote = (name: string, text = line(name)) => ({
    path: `src/${name}.ts`,
    line: 1,
    text,
  });
  const finding = (title: string, code: object[], severity = "high") => ({
    severity,
    title,
    impact: "People pay too much.",
    expected: "Ten",
    actual: "Twelve",
    steps: "Read the file.",
    suggestedFix: "Fix the total.",
    evidence: "The quoted line.",
    rootCause: "The total is wrong.",
    duplicateOf: null,
    code,
  });
  const save = async (findings: object[]) => {
    asked.length = most = 0;
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        task: randomUUID(),
        maxCostCents: 100,
      }),
    );
    const started = await new Runner(store).startRun(agent.id);
    const run = store.update("run", started.id, {
      investigation: {
        repository: "acme/shop",
        branch: "main",
        commit: "a".repeat(40),
      },
      model: "gpt-6-luna",
    });
    const report = {
      findings,
      blockers: [],
      blockersStoppedTesting: false,
      coverage: { tested: ["Totals"], notTested: [] },
    };
    try {
      await saveAutonomousFindings(store, run, JSON.stringify(report), []);
    } finally {
      store.update("run", run.id, { state: "completed" });
    }
    return {
      titles: store.forRun("finding", run.id).map(({ title }) => title),
      code: store
        .forRun("finding", run.id)
        .map(({ sourceCode }) => sourceCode?.map(({ path }) => path)),
      events: store
        .forRun("event", run.id)
        .map(({ message }) => message)
        .filter((text) => /not saved/.test(text)),
    };
  };
  const names = Array.from({ length: 9 }, (_, index) => `file${index}`);
  const fine = await save([
    ...names.map((name) => finding(name, [quote(name)])),
    finding("shared", [quote("extra"), quote("file3")]),
    finding("nothing", [quote("unread")], "none"),
  ]);
  assert.deepEqual(fine.titles, [...names, "shared"]);
  assert.deepEqual(fine.code.at(-1), ["src/extra.ts", "src/file3.ts"]);
  assert.deepEqual(fine.code[4], ["src/file4.ts"]);
  assert.deepEqual(asked.toSorted(), ["extra", ...names]);
  assert.equal(most, 8);

  const mixed = await save([
    finding("missing", [quote("gone")]),
    finding("first", [quote("one")]),
    finding("invented", [quote("two", "this line is not in the file")]),
    finding("second", [quote("three")]),
  ]);
  assert.deepEqual(mixed.titles, ["first", "second"]);
  assert.equal(mixed.events.length, 2);
  assert.match(mixed.events[0]!, /Finding 1|gone/);
  assert.match(mixed.events[1]!, /Finding 3|two/);

  down = true;
  await assert.rejects(save(names.map((name) => finding(name, [quote(name)]))));
  assert.equal(open, 0);
  assert(asked.length <= 8, String(asked.length));
});
