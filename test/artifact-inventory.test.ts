// Failures: retention relists inventory for every file; a cache escapes its pass,
// account or turn; concurrent passes share files; a failed pass poisons retries;
// cached metadata bypasses path, ownership or actual-byte limits.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { AgentsAPI } from "../src/provider.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import type { Run } from "../src/domain.ts";

const inventory = (session = "session", turn = "turn") => ({
  data: Array.from({ length: 5 }, (_, i) => ({
    id: `file-${i}`,
    object: "agent.session.artifact" as const,
    created_at: 1,
    environment_id: "environment",
    session_id: session,
    turn_id: turn,
    path: `/workspace/outputs/file-${i}.txt`,
    size_bytes: 8,
  })),
  has_more: false,
});

test("retaining five outputs lists inventory once and preserves every file", async (t) => {
  let listings = 0;
  const downloads: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname.endsWith("/artifacts")) {
        listings++;
        return Response.json(inventory());
      }
      assert(req.url.endsWith("/content"));
      downloads.push(req.url);
      return new Response("verified");
    },
  );
  const rows: any[] = [];
  const store = {
    forRun: async (kind: string) => (kind === "evidence" ? [...rows] : []),
    withUploads: (_evidence: object[], work: (uploads: []) => unknown) =>
      work([]),
    insert: async (_kind: string, row: unknown) => {
      const saved = { id: String(rows.length), ...(row as object) };
      rows.push(saved);
      return saved;
    },
    update: async () => {},
  } as unknown as PostgresStore;
  const run = {
    id: "run",
    sessionId: "session",
    phase: "explore",
    snapshot: { project: { origin: "https://example.test" } },
  } as Run;
  await retainNativeArtifacts(
    store,
    run,
    new AgentsAPI("synthetic"),
    "turn",
    [],
    false,
  );
  assert.equal(rows.length, 5);
  assert(rows.every((row) => row.observation.body === "verified"));
  assert.equal(downloads.length, 5);
  assert.equal(listings, 1);
  await mkdir("test-results/artifact-inventory", { recursive: true });
  await writeFile(
    "test-results/artifact-inventory/receipt.json",
    JSON.stringify(
      {
        command:
          "node --import ./test/offline-openai.ts --test test/artifact-inventory.test.ts",
        environment: "synthetic provider HTTP; no paid requests",
        outputFiles: rows.length,
        inventoryRequests: listings,
        contentRequests: downloads.length,
        retainedBytesMatch: rows.every(
          (row) => row.observation.body === "verified",
        ),
      },
      null,
      2,
    ),
  );
});

import {
  withArtifactInventory,
  artifactInventory,
} from "../src/artifact-inventory.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";

for (const provider of ["OpenAI", "Anthropic", "Google"]) {
  test(`${provider} reuses only its scoped inventory and still bounds downloads`, async (t) => {
    const journal = memoryGoogleJournal();
    await journal.save({
      id: "session",
      kind: "session",
      revision: 0,
      metadata: {},
      environment: "environment",
    });
    const api =
      provider === "OpenAI"
        ? new AgentsAPI("synthetic")
        : provider === "Anthropic"
          ? new AnthropicAgentsAPI("synthetic")
          : new GoogleAgentsAPI("synthetic", journal);
    let listings = 0,
      downloads = 0,
      oversized = false;
    const page = inventory();
    // The list boundary is synthetic; the production artifact download method,
    // provider transport, stream reader and retention entry point stay real.
    t.mock.method(api, "listArtifacts", async () => {
      listings++;
      return structuredClone(page);
    });
    t.mock.method(globalThis, "fetch", async () => {
      downloads++;
      return new Response(oversized ? "x".repeat(30) : "verified");
    });
    const read = (
      path = page.data[0]!.path,
      turn = "turn",
      session = "session",
      limit = 20,
    ) => api.artifactFile(session, turn, path, limit);
    await withArtifactInventory(api, "session", "turn", async () => {
      for (const file of page.data)
        assert.equal((await read(file.path)).toString(), "verified");
      assert.equal(listings, 1);
      await assert.rejects(
        () => read("/workspace/outputs/../secret"),
        /Invalid artifact path/,
      );
      await assert.rejects(
        () => read(undefined, "turn", "session", 7),
        /bounded artifact/,
      );
      await assert.rejects(() => read(undefined, "other"), /bounded artifact/);
      await assert.rejects(
        () => read(undefined, "turn", "other"),
        /bounded artifact|session is unavailable/,
      );
      assert.equal(downloads, 5);
      oversized = true;
      await assert.rejects(() => read(), /storage limit/);
      oversized = false;
    });
    const previous = listings;
    await read();
    await read();
    assert.equal(
      listings,
      previous + 2,
      "standalone calls fetch fresh inventory",
    );
    await assert.rejects(
      () =>
        withArtifactInventory(api, "session", "turn", async () => {
          throw new Error("interrupted");
        }),
      /interrupted/,
    );
    const afterFailure = listings;
    await withArtifactInventory(api, "session", "turn", async () => {
      await read();
    });
    assert.equal(listings, afterFailure + 1, "a retry fetches fresh inventory");
  });
}

test("inventory passes isolate API instances, turns, concurrent work and nested scopes", async (t) => {
  const api = new AgentsAPI("synthetic"),
    other = new AgentsAPI("synthetic");
  let listings = 0;
  t.mock.method(api, "listArtifacts", async (session: string) => {
    const page = inventory(session, String(++listings));
    return page;
  });
  t.mock.method(other, "listArtifacts", async () =>
    inventory("different-account"),
  );
  const results = await Promise.all(
    ["session-a", "session-b"].map((session) =>
      withArtifactInventory(api, session, "turn", async () => {
        const first = await artifactInventory(api, session, "turn");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(await artifactInventory(api, session, "turn"), first);
        assert.equal(
          (await artifactInventory(other, session, "turn")).data[0]!.session_id,
          "different-account",
        );
        assert.notDeepEqual(
          await artifactInventory(api, session, "different-turn"),
          first,
        );
        await withArtifactInventory(api, session, "nested", async () => {
          assert.notDeepEqual(
            await artifactInventory(api, session, "nested"),
            first,
          );
        });
        assert.deepEqual(await artifactInventory(api, session, "turn"), first);
        return first.data[0]!.session_id;
      }),
    ),
  );
  assert.deepEqual(results, ["session-a", "session-b"]);
});
