// Failures: one capture repeats provider reads; concurrent/nested captures mix
// sessions or API identities; failed or completed scopes poison later captures;
// item/turn readers see different histories during the same capture.
import test from "node:test";
import assert from "node:assert/strict";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";
import { captureSessionTrace } from "../src/traces.ts";
import type { Storage } from "../src/storage.ts";
import type { Run } from "../src/domain.ts";

test("Google trace snapshots share reads only within their capture", async (t) => {
  const journal = memoryGoogleJournal();
  for (const id of ["a", "b"])
    await journal.save({
      id,
      revision: 0,
      kind: "session",
      metadata: {},
      phase: "ready",
      created: 1,
      model: "gemini-4-hydrogen",
      turns: [{ id, status: "in_progress", steps: [] }],
      queued: [],
      results: {},
      budgetCents: 100,
    });
  let reads = 0;
  let fail = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    reads++;
    if (fail) throw new Error("interrupted");
    const id = new URL(String(input)).pathname.split("/").at(-1)!;
    return Response.json({ id, status: "in_progress", steps: [] });
  });
  const api = new GoogleAgentsAPI("synthetic", journal);
  const store = {
    traceCursor: async () => ({
      sessionStatus: "in_progress",
      turnId: "a",
      turnStatus: "in_progress",
    }),
    insert: async () => {
      throw new Error("unchanged trace must not write");
    },
  } as unknown as Storage;
  await captureSessionTrace(
    store,
    {
      id: "00000000-0000-4000-8000-000000000001",
      phase: "explore",
      snapshot: { agent: { mode: "vanilla" } },
    } as Run,
    api,
    { id: "a", status: "in_progress" } as Awaited<
      ReturnType<GoogleAgentsAPI["retrieve"]>
    >,
  );
  assert.equal(reads, 1, "one provider refresh for items and turns");
  const params = { limit: 100, order: "asc" as const },
    options = { timeout: 1000 };
  const pair = (client = api, id = "a") =>
    Promise.all([
      client.listItems(id, params, options),
      client.listTurns(id, params, options),
    ]);
  let before = reads;
  await Promise.all([
    api.withTraceSnapshot("a", () => pair()),
    api.withTraceSnapshot("b", () => pair(api, "b")),
  ]);
  assert.equal(reads - before, 2, "concurrent captures each own one refresh");
  before = reads;
  await api.withTraceSnapshot("a", async () => {
    await pair();
    await api.withTraceSnapshot("b", () => pair(api, "b"));
    await pair();
    const other = new GoogleAgentsAPI("other-key", journal);
    await other.withTraceSnapshot("a", () => pair(other));
  });
  assert.equal(
    reads - before,
    3,
    "nested captures restore the outer snapshot and isolate API keys",
  );
  fail = true;
  await assert.rejects(
    api.withTraceSnapshot("a", () => pair()),
    /interrupted/,
  );
  fail = false;
  before = reads;
  await api.withTraceSnapshot("a", () => pair());
  assert.equal(
    reads - before,
    1,
    "a failed capture cannot poison a later capture",
  );
  before = reads;
  await pair();
  assert.equal(
    reads - before,
    2,
    "ordinary reads do not keep a stale snapshot",
  );
});
