import test from "node:test";
import assert from "node:assert/strict";
import {
  EARLY_READ_MS,
  EarlyReads,
  findingReads,
  keptPagesOf,
  readsOnly,
  rememberFindings,
  rememberedFinding,
} from "../web/early-reads.ts";
import type { RequestFn } from "../web/model.ts";

test("an early read serves one reader while it is recent", async () => {
  const reads = new EarlyReads();
  let asked = 0;
  const load = async () => ++asked;
  reads.start("/api/runs/a", load, 1000);
  // Resting on the link again does not ask twice.
  reads.start("/api/runs/a", load, 1500);
  assert.equal(asked, 1);
  assert.equal(await reads.peek("/api/runs/a", 2000), 1);
  assert.equal(await reads.take("/api/runs/a", 2000), 1);
  assert.equal(reads.take("/api/runs/a", 2000), undefined);
  reads.start("/api/runs/a", load, 3000);
  assert.equal(reads.take("/api/runs/a", 3000 + EARLY_READ_MS), undefined);
  assert.equal(asked, 2);
});

test("a failed early read leaves the error to its reader", async () => {
  const reads = new EarlyReads();
  reads.start("/api/runs/a", () => Promise.reject(new Error("offline")));
  assert.equal(await reads.take("/api/runs/a"), undefined);
});

test("a change forgets what was read before it", () => {
  const reads = new EarlyReads();
  reads.start("/api/runs/a", async () => 1);
  reads.clear();
  assert.equal(reads.take("/api/runs/a"), undefined);
  assert.equal(readsOnly("GET", "/api/state"), true);
  assert.equal(readsOnly("POST", "/api/findings/search"), true);
  assert.equal(readsOnly("POST", "/api/history/search?x=1"), true);
  assert.equal(readsOnly("PUT", "/api/findings/a/read"), true);
  assert.equal(readsOnly("PUT", "/api/findings/a/queue"), false);
  assert.equal(readsOnly("POST", "/api/findings/a/fix-request"), false);
  assert.equal(readsOnly("DELETE", "/api/tokens/a"), false);
});

test("a finding's reads follow what its page will show", () => {
  const one = (() => Promise.reject()) as unknown as RequestFn;
  const other = (() => Promise.reject()) as unknown as RequestFn;
  rememberFindings(
    one,
    [
      { id: "f", runId: "r", projectId: "p", status: "confirmed" },
      { id: "g", runId: "r", projectId: "p", status: "fixed" },
      {
        id: "h",
        runId: "r",
        projectId: "p",
        status: "confirmed",
        pullRequest: { number: 3 },
      },
    ],
    "clerk:user a",
  );
  assert.deepEqual(findingReads("f", rememberedFinding(one, "f")), [
    "/api/findings/f/queue",
    "/api/runs/r?view=results",
    "/api/runs/r/logs?findingId=f&limit=8",
    "/api/projects/p/repairs",
    "/api/findings/f/linear/context",
    "/api/findings/team?workspaceOwner=clerk%3Auser%20a",
  ]);
  assert.deepEqual(findingReads("g", rememberedFinding(one, "g")), [
    "/api/findings/g/queue",
    "/api/runs/r?view=results",
    "/api/runs/r/logs?findingId=g&limit=8",
    "/api/findings/team?workspaceOwner=clerk%3Auser%20a",
  ]);
  assert(
    !findingReads("h", rememberedFinding(one, "h")).includes(
      "/api/projects/p/repairs",
    ),
  );
  // Another sign-in or workspace knows nothing of this list.
  assert.equal(rememberedFinding(other, "f"), undefined);
  assert.deepEqual(findingReads("f", rememberedFinding(other, "f")), [
    "/api/findings/f/queue",
  ]);
});

test("kept pages belong to one request function and go after a change", () => {
  const one = (() => Promise.reject()) as unknown as RequestFn;
  const other = (() => Promise.reject()) as unknown as RequestFn;
  keptPagesOf(one).set("/api/runs/a", { run: "a" });
  assert.deepEqual(keptPagesOf(one).get("/api/runs/a"), { run: "a" });
  // Another sign-in or workspace never sees it.
  assert.equal(keptPagesOf(other).get("/api/runs/a"), undefined);
  for (let index = 0; index < 40; index++)
    keptPagesOf(one).set(`/api/runs/${index}`, index);
  assert.equal(keptPagesOf(one).get("/api/runs/a"), undefined);
  assert.equal(keptPagesOf(one).get("/api/runs/39"), 39);
  // A read that began before a change does not bring back what the change
  // made old; one that began after it is kept.
  const before = keptPagesOf(one).reading();
  keptPagesOf(one).clear();
  assert.equal(keptPagesOf(one).get("/api/runs/39"), undefined);
  before("/api/runs/39", "old");
  assert.equal(keptPagesOf(one).get("/api/runs/39"), undefined);
  keptPagesOf(one).reading()("/api/runs/39", "new");
  assert.equal(keptPagesOf(one).get("/api/runs/39"), "new");
});
