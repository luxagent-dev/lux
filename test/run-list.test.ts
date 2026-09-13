import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

test("run lists count findings once and refresh counts on each render", async () => {
  const source = await readFile(
    new URL("../web/app.ts", import.meta.url),
    "utf8",
  );
  const parsed = ts.createSourceFile(
    "app.ts",
    source,
    ts.ScriptTarget.ES2023,
    true,
  );
  const functions = parsed.statements.filter(
    (node) =>
      ts.isFunctionDeclaration(node) &&
      ["runRow", "runList"].includes(node.name?.text ?? ""),
  );
  assert.equal(functions.length, 2);
  // Run the actual render functions without starting the page polling loop.
  const code = ts.transpileModule(
    functions.map((node) => node.getText(parsed)).join("\n"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.None,
      },
    },
  ).outputText;
  const context = {
    state: { findings: [] as { runId: string; status: string }[] },
    runPage: 0,
    esc: (value: unknown) => String(value ?? ""),
    date: (value: string) => value,
    badge: (value: string) => value,
  };
  const render = runInNewContext(`${code}\nrunList`, context) as (
    runs: unknown[],
  ) => string;
  const runs = Array.from({ length: 105 }, (_, i) => ({
    id: `run-${i}`,
    agentName: `Agent ${i}`,
    createdAt: "2026-09-13",
    actions: i,
    state: "completed",
  }));
  const findings = Array.from({ length: 10000 }, (_, i) => ({
    runId: `run-${i % 110}`,
    status: ["confirmed", "candidate", "unresolved", "duplicate"][i % 4]!,
  }));
  let visits = 0;
  context.state.findings = new Proxy(findings, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) visits++;
      return Reflect.get(target, property, receiver);
    },
  });
  const check = (selected: typeof runs, page: number) => {
    context.runPage = page;
    visits = 0;
    const html = render(selected);
    const visible = selected.slice(
      context.runPage * 50,
      (context.runPage + 1) * 50,
    );
    assert.deepEqual(
      [...html.matchAll(/href="#run\/([^"]+)"/g)].map((match) => match[1]),
      visible.map((run) => run.id),
    );
    assert.deepEqual(
      [...html.matchAll(/confirmed findings: (\d+)/g)].map((match) =>
        Number(match[1]),
      ),
      visible.map(
        (run) =>
          findings.filter((f) => f.runId === run.id && f.status === "confirmed")
            .length,
      ),
    );
    assert.equal(
      visits,
      findings.length,
      "Findings must be visited only once per render",
    );
    assert(
      html.includes(
        `Page ${context.runPage + 1} of ${Math.max(1, Math.ceil(selected.length / 50))}`,
      ),
    );
    return html;
  };
  assert(check(runs, 0).includes('data-run-page="-1" disabled'));
  check(runs, 1);
  assert(check(runs, 99).includes('data-run-page="3" disabled'));
  assert.equal(context.runPage, 2);
  // The agent page and filtered run pages use the same list renderer.
  check(
    runs.filter((_, i) => i % 3 === 0),
    0,
  );
  findings[0]!.status = "duplicate";
  findings[1]!.status = "confirmed";
  check(runs, 0);
  findings.splice(0);
  check(runs, 0);
  check([], 0);
});
