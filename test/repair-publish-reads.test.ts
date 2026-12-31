// Failures: publishing a fix asks GitHub about the base, the pull request, the
// commit and the requester one after another; a changed base or pull request is
// reported as something else, or something is written; a slow answer is not
// waited for, so the fix is claimed before every read is done; an unread failure
// ends the process; the signing rules of both branches are read one after another,
// or one of them is missed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { publishRepair } from "../src/repair-github.ts";
import type { Run } from "../src/domain.ts";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sha = (letter: string) => letter.repeat(40);

async function publish(
  changes: Record<string, unknown> = {},
  // The branches with a signing rule, for a fix from a connected GitHub app.
  signed?: string[],
) {
  const id = randomUUID();
  const branch = `lux/fix-${randomUUID()}`;
  let run = {
    id,
    state: "running",
    deadline: Date.now() + 60000,
    snapshot: {
      project: signed ? { repairSettings: { installationId: 42 } } : {},
      agent: {},
    },
    repairRequesterId: 73,
    repair: {
      findingId: randomUUID(),
      repository: "acme/shop",
      baseBranch: "main",
      workspace: {
        startScript: "dev",
        checkScripts: ["unit"],
        sourcePaths: ["src"],
      },
      baseSha: sha("a"),
      startSha: sha("f"),
      branch,
      pullNumber: 7,
      title: "Keep the color",
      expected: "Green",
      actual: "Red",
      steps: "Reload",
      revision: 1,
    },
  } as unknown as Run;
  let open = 0,
    most = 0,
    rules = 0,
    mostRules = 0,
    claimedDuring = -1;
  const writes: string[] = [];
  const store = {
    get: async () => run,
    update: async (_kind: string, _id: string, change: Partial<Run>) => {
      if (change.repairPublishing) claimedDuring = open;
      return (run = { ...run, ...change });
    },
    transaction: async (work: () => unknown) => work(),
    event: async () => {},
  } as unknown as Parameters<typeof publishRepair>[0];
  const root = "/repos/acme/shop";
  const pull = {
    number: 7,
    title: "Keep the color",
    html_url: "https://github.com/acme/shop/pull/7",
    created_at: "2026-12-01T00:00:00Z",
    state: "open",
    draft: true,
    user: { login: "lux" },
    head: { ref: branch, sha: sha("f") },
    base: { ref: "main", repo: { full_name: "acme/shop" } },
  };
  const answers: Record<string, unknown> = {
    [`${root}/git/ref/heads/main`]: { object: { sha: sha("a") } },
    [`${root}/pulls/7`]: pull,
    [`${root}/git/commits/${sha("f")}`]: { tree: { sha: sha("e") } },
    "/user/73": { id: 73, login: "maya", type: "User" },
    ...Object.fromEntries(
      Object.entries(changes).map(([path, value]) => [
        path.startsWith("/user") ? path : root + path,
        value === "closed" ? { ...pull, state: "closed" } : value,
      ]),
    ),
  };
  const asked: string[] = [];
  let commit: any;
  const media = Buffer.from([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...Array.from({ length: 200 }, () => 0),
  ]).toString("base64");
  const file = (path: string) => ({
    path,
    content: Buffer.from("fixed").toString("base64"),
    mode: "100644" as const,
  });
  const result = await publishRepair(
    store,
    run,
    {
      summary: "Keep green",
      description: "Before: red. After: green.",
      kind: "image",
      focus: {
        before: { x: 0, y: 0, width: 100, height: 100 },
        after: { x: 0, y: 0, width: 100, height: 100 },
      },
      files: [file("src/value.ts"), file("scripts/lux-regression.mts")],
      media: {
        before: { ...file(`recordings/lux/${id}/before.png`), content: media },
        after: { ...file(`recordings/lux/${id}/after.png`), content: media },
      },
      checks: ["before", "after", "unit"].map((name) => ({
        name,
        code: name === "before" ? 1 : 0,
        output: name === "before" ? "AssertionError" : "passed",
      })),
    },
    async (path: string, method = "GET", body?: any) => {
      if (method !== "GET") {
        writes.push(`${method} ${path}`);
        if (path.endsWith("/git/commits")) commit = body;
        return path.includes("/pulls")
          ? { ...pull, head: { ref: branch, sha: sha("d") } }
          : { sha: sha("d") };
      }
      const rule = path.match(/\/rules\/branches\/([^?]+)/)?.[1];
      if (rule) {
        mostRules = Math.max(mostRules, ++rules);
        await pause(20);
        rules--;
        const name = decodeURIComponent(rule) === "main" ? "base" : "fix";
        return signed!.includes(name) ? [{ type: "required_signatures" }] : [];
      }
      asked.push(path);
      most = Math.max(most, ++open);
      // The requester's profile is the slowest answer.
      await pause(path.startsWith("/user") ? 60 : 20);
      open--;
      const answer = answers[path];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  ).catch((error: Error) => error);
  return { result, most, mostRules, writes, asked, claimedDuring, commit, run };
}

test("publishing a fix asks GitHub what it can together", async () => {
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  try {
    const fine = await publish();
    assert(!(fine.result instanceof Error), String(fine.result));
    assert.equal(fine.asked.slice(0, 4).length, 4);
    assert.equal(fine.most, 4);
    assert.equal(fine.claimedDuring, 0);
    assert.equal(fine.commit.author.name, "maya");
    assert.deepEqual(fine.commit.parents, [sha("f")]);

    const lost = new Error("GitHub is unavailable");
    for (const [changes, message] of [
      [
        {
          "/git/ref/heads/main": { object: { sha: sha("b") } },
          "/pulls/7": lost,
          [`/git/commits/${sha("f")}`]: lost,
        },
        /main changed/,
      ],
      [{ "/pulls/7": "closed", "/user/73": lost }, /reviewed PR changed/],
      [{ [`/git/commits/${sha("f")}`]: lost }, /unavailable/],
    ] as const) {
      const refused = await publish(changes);
      assert(refused.result instanceof Error);
      assert.match(refused.result.message, message);
      assert.deepEqual(refused.writes, []);
      assert.equal(refused.run.repairPublishing, undefined);
    }
    await pause(80);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", note);
  }
});

test("publishing a fix reads both branches' signing rules together", async () => {
  for (const signed of [[], ["base"], ["fix"], ["base", "fix"]]) {
    const { result, mostRules, commit } = await publish({}, signed);
    assert(!(result instanceof Error), String(result));
    assert.equal(mostRules, 2);
    // GitHub signs a commit only when Lux leaves its identities out.
    assert.equal(
      commit.author === undefined,
      signed.length > 0,
      String(signed),
    );
  }
});
