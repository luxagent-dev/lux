// Failures: a restart forgets interactions; lost create replies start paid work
// twice; concurrent mutations overwrite history; stop deletes a running sandbox;
// incomplete budgets look successful; thought/cache usage is billed incorrectly;
// custom tools, queued steering, artifacts, or credentials cross accounts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";

test("Google interaction chains survive adapter restart, tools, steering, and cleanup", async (t) => {
  const journal = memoryGoogleJournal();
  const interactions = new Map<string, any>();
  const deleted: string[] = [];
  let serial = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init),
        url = new URL(req.url);
      assert.equal(req.headers.get("x-goog-api-key"), "test-google-key");
      assert.equal(url.hostname, "generativelanguage.googleapis.com");
      const path = url.pathname.replace("/v1beta", "");
      if (path === "/environments" && req.method === "POST")
        return Response.json({ id: "env-test" });
      if (path === "/interactions" && req.method === "POST") {
        const body = await req.json();
        assert.equal(
          body.agent_config.model,
          serial === 0 ? "gemini-4-hydrogen" : "gemini-4-carbon",
        );
        assert(Number(body.agent_config.max_total_tokens) > 0);
        const id = "int-" + ++serial;
        const interaction = {
          id,
          created: "2026-11-28T00:00:00Z",
          status: serial === 1 ? "requires_action" : "completed",
          steps:
            serial === 1
              ? [
                  {
                    type: "function_call",
                    id: "call-1",
                    name: "echo",
                    arguments: { value: "ok" },
                  },
                ]
              : [
                  {
                    type: "model_output",
                    content: [{ type: "text", text: "done" }],
                  },
                ],
          usage: {
            total_input_tokens: 100,
            total_cached_tokens: 20,
            total_output_tokens: 10,
            total_thought_tokens: 5,
          },
        };
        if (serial === 2) {
          assert.equal(body.previous_interaction_id, "int-1");
          assert.equal(body.input[0].call_id, "call-1");
        }
        interactions.set(id, interaction);
        return Response.json(interaction);
      }
      if (req.method === "DELETE") {
        deleted.push(path);
        return Response.json({});
      }
      if (path.endsWith("/cancel")) {
        const value = interactions.get(path.split("/").at(-2)!);
        value.status = "cancelled";
        return Response.json(value);
      }
      if (path.startsWith("/interactions/"))
        return Response.json(interactions.get(path.split("/").at(-1)!));
      throw new Error("Unexpected " + req.method + " " + path);
    },
  );
  let api = new GoogleAgentsAPI("test-google-key", journal);
  const session = await api.create(
    "Use echo",
    [
      {
        type: "function",
        name: "echo",
        description: "Echo",
        parameters: { type: "object" },
      },
    ],
    "go",
    "run",
    "attempt",
    "gemini-4-hydrogen",
  );
  // Restore a session saved before the model changed.
  const saved = await journal.get(session.id);
  assert(saved);
  saved.model = "gemini-4-argon";
  await journal.save(saved);
  api = new GoogleAgentsAPI("test-google-key", journal);
  // Recovery must use the attempt identity without decrypting unrelated sessions.
  const enumeration = t.mock.method(journal, "list", async () => {
    throw new Error("Recovery enumerated every journal record");
  });
  assert.equal((await api.findAttempt("attempt", 0))?.id, session.id);
  assert.equal(await api.findAttempt("missing", 0), undefined);
  enumeration.mock.restore();
  const current = await api.retrieve(session.id, false);
  assert.equal(current.status, "requires_action");
  await api.result(session.id, current.required_actions[0] as any, {
    success: true,
    output: "ok",
  });
  const finished = await api.retrieve(session.id, false);
  assert.equal(finished.status, "idle");
  assert.equal(finished.usage?.input_tokens, 200);
  assert.equal(finished.usage?.output_tokens, 30);
  assert.equal(finished.usage?.input_tokens_details.cached_tokens, 40);
  const turn = await api.latestTurn(session.id);
  assert.equal(turn?.status, "completed");
  assert.equal(await api.finalAnswer(session.id, turn.id), "done");
  await api.message(session.id, "continue");
  assert.equal(serial, 3);
  await api.cancel(session.id);
  await api.delete(session.id);
  assert(deleted.includes("/environments/env-test"));
  assert.equal(deleted.filter((x) => x.startsWith("/interactions/")).length, 3);
});

test("Google never replays a lost paid create response", async (t) => {
  const journal = memoryGoogleJournal();
  let starts = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init),
        path = new URL(req.url).pathname;
      if (path.endsWith("/environments"))
        return Response.json({ id: "env-uncertain" });
      if (path.endsWith("/interactions")) {
        starts++;
        throw new Error("connection lost");
      }
      if (req.method === "DELETE") return Response.json({});
      throw new Error("unexpected");
    },
  );
  const api = new GoogleAgentsAPI("test-google-key", journal);
  await assert.rejects(
    api.create("a", [], "b", "run", "lost", "gemini-4-hydrogen"),
  );
  await assert.rejects(
    api.create("a", [], "b", "run", "lost", "gemini-4-hydrogen"),
  );
  assert.equal(starts, 1);
  const found = await api.findAttempt("lost", 0);
  assert(found);
  assert.equal(found.status, "failed");
});
