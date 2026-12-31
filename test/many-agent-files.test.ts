// The real Claude client and copy step against a synthetic network.
// Failure modes: a run that saves more than one page of files loses all of
// them, because Lux refuses the list; later pages are skipped silently; a
// listing that never ends keeps Lux reading forever.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import type { Run } from "../src/domain.ts";

test("a Claude run with several pages of files lists every file", async (t) => {
  let total = 250;
  let listings = 0;
  const at = "2026-11-28T00:00:02Z";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname === "/v1/files") {
        listings++;
        const start = Number(url.searchParams.get("page") || 0);
        const end = Math.min(start + 100, total);
        return Response.json({
          data: Array.from({ length: end - start }, (_, i) => ({
            id: `file_${start + i}`,
            type: "file",
            filename: `shot-${start + i}.png`,
            downloadable: true,
            created_at: "2026-11-28T00:00:03Z",
            size_bytes: 8,
          })),
          next_page: end < total ? String(end) : null,
        });
      }
      if (url.pathname.endsWith("/events"))
        return Response.json({
          data: [
            {
              id: "message",
              type: "user.message",
              processed_at: at,
              content: [{ type: "text", text: "Test" }],
            },
            {
              id: "idle",
              type: "session.status_idle",
              processed_at: at,
              stop_reason: { type: "end_turn" },
            },
          ],
          next_page: null,
        });
      return Response.json({
        id: "sesn_test",
        status: "idle",
        created_at: "2026-11-28T00:00:00Z",
        agent: { model: { id: "claude-sonnet-5-5" } },
        metadata: {},
        usage: {},
      });
    },
  );
  const api = new AnthropicAgentsAPI("synthetic");
  const { data } = await api.listArtifacts("sesn_test");
  assert.equal(new Set(data.map((file) => file.id)).size, 250);
  assert.equal(listings, 3);

  total = Number.MAX_SAFE_INTEGER;
  listings = 0;
  const endless = await api.listArtifacts("sesn_test");
  assert.equal(listings, 10);
  assert.equal(endless.data.length, 1000);
  assert.equal(endless.has_more, true);

  // Copying says which files it left out, and still copies the rest.
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => lines.push(line));
  const rows: object[] = [];
  const store = {
    owner: "clerk:user_files",
    forRun: async () => [],
    withUploads: (_evidence: object[], work: (uploads: []) => unknown) =>
      work([]),
    insert: async (_kind: string, row: object) => rows.push(row),
    update: async () => {},
  } as unknown as PostgresStore;
  const file = (id: string, size_bytes: number) => ({
    id,
    object: "agent.session.artifact" as const,
    created_at: 1,
    environment_id: "anthropic",
    session_id: "sesn_test",
    turn_id: "turn",
    path: `/workspace/outputs/${id}.txt`,
    size_bytes,
  });
  t.mock.method(api, "listArtifacts", async () => ({
    data: [file("kept", 4), file("huge", 50_000_000)],
    has_more: true,
  }));
  t.mock.method(api, "artifactFile", async () => Buffer.from("kept"));
  await retainNativeArtifacts(
    store,
    {
      id: "run",
      sessionId: "sesn_test",
      phase: "explore",
      snapshot: { project: { origin: "https://example.test" } },
    } as Run,
    api,
    "turn",
    [],
    false,
  );
  assert.equal(rows.length, 1);
  const left = lines
    .map((line) => JSON.parse(line))
    .filter((line) => line.message.includes("were not kept"));
  assert.equal(left.length, 1);
  assert.equal(left[0].runId, "run");
  assert.equal(left[0].detail.tooLarge, 1);
  assert.equal(left[0].detail.saving, 1);
  assert.equal(left[0].detail.moreThanLuxLists, true);

  await mkdir("test-results/many-agent-files", { recursive: true });
  await writeFile(
    "test-results/many-agent-files/receipt.json",
    JSON.stringify({ passed: true, listed: data.length, pageLimit: 10 }),
  );
});
