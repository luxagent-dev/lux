import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmedFindingCounts } from "../web/model.ts";

test("confirmed finding counts use one pass and reflect current data", () => {
  const statuses = [
    "confirmed",
    "candidate",
    "unresolved",
    "duplicate",
  ] as const;
  const findings = Array.from({ length: 10_000 }, (_, index) => ({
    runId: `run-${index % 110}`,
    status: statuses[index % statuses.length]!,
  }));
  let visits = 0;
  const observed = new Proxy(findings, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) visits++;
      return Reflect.get(target, property, receiver);
    },
  });

  const counts = confirmedFindingCounts(observed);
  assert.equal(visits, findings.length);
  for (let run = 0; run < 110; run++)
    assert.equal(
      counts.get(`run-${run}`) ?? 0,
      findings.filter(
        (finding) =>
          finding.runId === `run-${run}` && finding.status === "confirmed",
      ).length,
    );

  findings[0]!.status = "duplicate";
  findings[1]!.status = "confirmed";
  const updated = confirmedFindingCounts(findings);
  assert.equal(updated.get("run-0"), (counts.get("run-0") ?? 0) - 1);
  assert.equal(updated.get("run-1"), (counts.get("run-1") ?? 0) + 1);
});
