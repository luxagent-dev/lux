// Failures: Lux waits for a Claude session before it asks for its history, and
// for the file list before both; turns or files change or lose their order; a
// file from before the first turn is listed; a refused read is hidden
// or ends the process.
import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";

const at = (second: number) => `2026-11-28T00:00:0${second}Z`;
const turn = (id: string, start: number) => [
  {
    id,
    type: "user.message",
    processed_at: at(start),
    content: [{ type: "text", text: "Test" }],
  },
  {
    id: `${id}-idle`,
    type: "session.status_idle",
    processed_at: at(start + 2),
    stop_reason: { type: "end_turn" },
  },
];

test("a Claude session's turns and files are read together", async (t) => {
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  let open = 0,
    most = 0,
    refused = "",
    asked: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      const kind = pathname.endsWith("/events")
        ? "events"
        : pathname === "/v1/files"
          ? "files"
          : "session";
      asked.push(kind);
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, kind === refused ? 5 : 40));
      open--;
      if (kind === refused)
        return Response.json(
          {
            type: "error",
            error: { type: "invalid_request_error", message: "No" },
          },
          { status: 400 },
        );
      if (kind === "events")
        return Response.json({
          data: [...turn("one", 1), ...turn("two", 5)],
          next_page: null,
        });
      if (kind === "files")
        return Response.json({
          data: [0, 2, 6, 7].map((second) => ({
            id: `file_${second}`,
            type: "file",
            filename: `shot-${second}.png`,
            downloadable: true,
            created_at: at(second),
            size_bytes: 8,
          })),
          next_page: null,
        });
      return Response.json({
        id: "sesn_test",
        status: "idle",
        created_at: at(0),
        agent: { model: { id: "claude-sonnet-5-5" } },
        metadata: {},
        usage: {},
      });
    },
  );
  const api = new AnthropicAgentsAPI("synthetic");
  const measure = async <T>(work: () => Promise<T>) => {
    most = 0;
    asked = [];
    const result = await work().catch((error: Error) => error);
    await new Promise((done) => setTimeout(done, 60));
    return { result, most, asked: asked.toSorted() };
  };
  const list = (order: "asc" | "desc", limit = 10, after?: string) =>
    api.listTurns("sesn_test", { limit, order, after }, { timeout: 1000 });
  const turns = await measure(() => list("asc"));
  assert(!(turns.result instanceof Error));
  assert.deepEqual(
    turns.result.data.map(({ id, status }) => [id, status]),
    [
      ["one", "completed"],
      ["two", "completed"],
    ],
  );
  assert.equal(turns.most, 2);
  assert.deepEqual(turns.asked, ["events", "session"]);
  const last = await list("desc", 1);
  assert.deepEqual(
    last.data.map(({ id }) => id),
    ["two"],
  );
  assert.equal(last.has_more, true);
  await assert.rejects(list("asc", 10, "missing"), /cursor is unavailable/);

  const files = await measure(() => api.listArtifacts("sesn_test"));
  assert(!(files.result instanceof Error), String(files.result));
  assert.deepEqual(
    files.result.data.map(({ id, turn_id }) => [id, turn_id]),
    [
      ["file_7", "two"],
      ["file_6", "two"],
      ["file_2", "two"],
    ],
  );
  assert.equal(files.result.has_more, false);
  assert.equal(files.most, 2);
  assert.equal(files.asked.filter((kind) => kind === "files").length, 1);

  for (const kind of ["events", "files", "session"]) {
    refused = kind;
    if (kind !== "files")
      assert((await measure(() => list("asc"))).result instanceof Error, kind);
    const failed = await measure(() => api.listArtifacts("sesn_test"));
    assert(failed.result instanceof Error, kind);
  }
  assert.deepEqual(unhandled, []);
});
