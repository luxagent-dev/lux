import assert from "node:assert/strict";
import { test } from "node:test";
import { newBugCounts } from "../web/model.ts";

test("new bug counts use one pass and reflect current data", () => {
  const findings = Array.from({ length: 10_000 }, (_, index) => ({
    runId: `run-${index % 110}`,
    newBug: index % 4 === 0,
  }));
  let visits = 0;
  const observed = new Proxy(findings, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) visits++;
      return Reflect.get(target, property, receiver);
    },
  });

  const counts = newBugCounts(observed);
  assert.equal(visits, findings.length);
  for (let run = 0; run < 110; run++)
    assert.equal(
      counts.get(`run-${run}`) ?? 0,
      findings.filter(
        (finding) => finding.runId === `run-${run}` && finding.newBug,
      ).length,
    );

  findings[0]!.newBug = false;
  findings[1]!.newBug = true;
  const updated = newBugCounts(findings);
  assert.equal(updated.get("run-0"), (counts.get("run-0") ?? 0) - 1);
  assert.equal(updated.get("run-1"), (counts.get("run-1") ?? 0) + 1);
});
