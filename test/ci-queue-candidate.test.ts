import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubQueue } from "../scripts/queue-github.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const sha = "c".repeat(40);
const branch = `lux-queue/candidate/1-${head.slice(0, 12)}-${base.slice(0, 12)}`;
const readRef = `GET /git/ref/heads/${branch}`;
const createRef = "POST /git/refs";
const merge = "POST /merges";
const readCommit = `GET /git/commits/${sha}`;
const token = "fake-token-used-only-in-this-test";

for (const scenario of [
  { name: "new branch becomes visible", replies: [404, 201], passed: true },
  { name: "new branch never becomes visible", replies: [404, 404, 404, 404] },
  { name: "existing branch returns 404", replies: [404], existing: true },
  {
    name: "existing merged branch recovers through a ref read",
    replies: [204],
    existing: true,
    passed: true,
  },
  { name: "new branch has a merge conflict", replies: [409] },
  { name: "merge retry response is lost", replies: [404, "lost"] },
  { name: "branch creation response is lost", replies: [], lostCreate: true },
]) {
  test(`candidate: ${scenario.name}`, async (t) => {
    const cloud = new GithubQueue();
    cloud.token = async () => token;
    const calls: string[] = [];
    const replies = [...scenario.replies];
    const lost = new Error("Fake connection closed");
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        assert(init.signal);
        const path = new URL(url).pathname.replace(
          /^\/repos\/[^/]+\/[^/]+/,
          "",
        );
        const call = `${init.method} ${path}`;
        calls.push(call);
        switch (call) {
          case readRef:
            return scenario.existing
              ? Response.json({
                  object: { sha: calls.includes(merge) ? sha : base },
                })
              : Response.json({ message: "Not Found" }, { status: 404 });
          case createRef:
            assert.deepEqual(JSON.parse(String(init.body)), {
              ref: `refs/heads/${branch}`,
              sha: base,
            });
            if (scenario.lostCreate) throw lost;
            return Response.json({ object: { sha: base } }, { status: 201 });
          case merge: {
            assert.deepEqual(JSON.parse(String(init.body)), {
              base: branch,
              head,
              commit_message: "Integrate Lux pull request #1",
            });
            const reply = replies.shift();
            if (reply === "lost") throw lost;
            assert(typeof reply === "number", "Unexpected extra merge request");
            if (reply === 204) return new Response(null, { status: 204 });
            return Response.json(
              reply === 201
                ? { sha }
                : { message: reply === 404 ? "Not Found" : "Merge conflict" },
              { status: reply },
            );
          }
          case readCommit:
            return Response.json({
              tree: { sha: "tree" },
              parents: [{ sha: base }, { sha: head }],
            });
          default:
            throw new Error(`Unexpected fake request ${call}`);
        }
      },
    );
    const candidate = cloud.candidate(1, base, head);
    if (scenario.passed) {
      assert.deepEqual(await candidate, {
        sha,
        tree: "tree",
        base,
        head,
        branch,
      });
    } else if (
      scenario.lostCreate ||
      scenario.replies.some((reply) => reply === "lost")
    ) {
      await assert.rejects(candidate, {
        message: lost.message,
        uncertain: true,
      });
    } else {
      const status = scenario.replies[0];
      await assert.rejects(candidate, {
        status,
        uncertain: false,
        message: `GitHub POST /merges failed (${status}). ${status === 404 ? "Not Found" : "Merge conflict"}.`,
      });
    }
    assert.deepEqual(calls, [
      readRef,
      ...(scenario.existing ? [] : [createRef]),
      ...scenario.replies.map(() => merge),
      ...(scenario.replies[0] === 204 ? [readRef] : []),
      ...(scenario.passed ? [readCommit] : []),
    ]);
  });
}

test("GitHub errors expose only recognized messages and keep their status", async (t) => {
  const cloud = new GithubQueue();
  cloud.token = async () => token;
  let response = Response.json(
    {
      message: "Validation Failed",
      errors: [{ token }],
      headers: { authorization: token },
    },
    { status: 422 },
  );
  t.mock.method(globalThis, "fetch", async () => response);
  await assert.rejects(cloud.api("/merges", "POST"), {
    status: 422,
    uncertain: false,
    message: "GitHub POST /merges failed (422). Validation Failed.",
  });
  for (const reply of [
    Response.json({ message: `Refused ${token}` }, { status: 503 }),
    Response.json({ error: token }, { status: 503 }),
    new Response(`Authorization: Bearer ${token}`, { status: 503 }),
  ]) {
    response = reply;
    await assert.rejects(cloud.api("/merges", "POST"), {
      status: 503,
      uncertain: true,
      message: "GitHub POST /merges failed (503).",
    });
  }
});
