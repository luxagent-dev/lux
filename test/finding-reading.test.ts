import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import {
  markFindingRead,
  presentFinding,
  failureSurface,
} from "../src/finding-reading.ts";
// Failure cases: another reader's dot clears; repeat reads change first-read time;
// reads change review state; concurrent reads overwrite; foreign/missing IDs succeed;
// unsafe or credential-bearing URLs become clickable; recordings leak in JSON.
test("reading is idempotent, per reader, and independent of review", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-reading-"));
  const store = new Store(directory);
  try {
    const finding = store.insert("finding", {
      title: "Failure",
      runId: "run",
      projectId: "project",
      surface: "https://example.com/checkout",
      expected: "saved",
      actual: "lost",
      steps: "save",
      basis: "observed",
      severity: "medium",
      status: "confirmed",
      evidenceIds: [],
      fingerprint: "reading",
    });
    const first = await markFindingRead(store, finding.id, "alice");
    assert.equal(
      (await markFindingRead(store, finding.id, "alice")).readAt,
      first.readAt,
    );
    assert.equal(
      presentFinding(store.get("finding", finding.id), "bob").readAt,
      undefined,
    );
    await Promise.all([
      markFindingRead(store, finding.id, "bob"),
      markFindingRead(store, finding.id, "carol"),
    ]);
    const current = store.get("finding", finding.id);
    assert.equal(current.status, "confirmed");
    assert.equal(current.queueState, undefined);
    for (const reader of ["alice", "bob", "carol"])
      assert(presentFinding(current, reader).readAt);
    assert.equal("readBy" in presentFinding(current, "alice"), false);
    await assert.rejects(markFindingRead(store, "missing", "alice"));
  } finally {
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("failure URLs keep useful paths and queries without credential links", () => {
  assert.deepEqual(
    failureSurface(
      "https://example.com/checkout?plan=pro&token=secret#password=secret",
    ),
    {
      label: "example.com/checkout?plan=pro",
      href: "https://example.com/checkout?plan=pro",
    },
  );
  assert.equal(failureSurface("javascript:alert(1)").href, undefined);
  assert.equal(
    failureSurface("https://user:password@example.com/a").href,
    undefined,
  );
  assert.equal(failureSurface("mcp:docs/search").label, "mcp:docs/search");
});
