// Failure cases: tokens cover other repositories; a state write loses another
// writer's change; a forged workflow result admits a candidate; API calls hang.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { GithubQueue } from "../scripts/queue-github.mjs";
import { Queue } from "../scripts/queue-core.mjs";

// Failure cases: a pinned release exceeds 300 files; a truncated list hides
// sensitive paths; a non-batch PR or forged batch name escapes its existing cap.
test("pinned releases enumerate every file within a bounded API limit", async () => {
  const sha = "a".repeat(40);
  for (const scenario of [
    { count: 425, total: 425, batch: true, pass: true },
    { count: 3000, total: 3000, batch: true, pass: true },
    { count: 3001, total: 3001, batch: true, pass: false },
    { count: 425, total: 400, batch: true, pass: false },
    { count: 301, total: 301, batch: false, pass: false },
    { count: 301, total: 301, batch: true, forged: true, pass: false },
  ]) {
    const cloud = new GithubQueue();
    let pages = 0;
    cloud.api = async (path) => {
      if (path === "/pulls/1")
        return {
          head: {
            sha,
            ref: scenario.batch
              ? `lux-queue/batch/${scenario.forged ? "b".repeat(40) : sha}`
              : "fix/example",
            repo: { full_name: "luxagent-dev/lux" },
          },
          base: { ref: "main" },
          changed_files: scenario.count,
          labels: [],
        };
      pages++;
      const page = Number(
        new URL(`https://api.test${path}`).searchParams.get("page"),
      );
      const start = (page - 1) * 100;
      return Array.from(
        { length: Math.max(0, Math.min(100, scenario.total - start)) },
        (_, i) => ({ filename: `src/file-${start + i}.ts` }),
      );
    };
    if (scenario.pass) {
      const pr = await cloud.pull(1);
      assert.equal(pr.files.length, scenario.count);
      assert.equal(pr.files.at(-1), `src/file-${scenario.count - 1}.ts`);
    } else await assert.rejects(cloud.pull(1));
    assert(pages <= 30, "GitHub file pagination must stay bounded");
  }
});

// Status updates must not add a second failure point after job admission;
// unchanged saves still reject concurrent writers, and real writes stay guarded.
test("unchanged queue state avoids writes while retaining the commit guard", async () => {
  const cloud = new GithubQueue();
  let current = "old";
  const writes: string[] = [];
  cloud.api = async (path, method = "GET") => {
    if (path === "/git/ref/heads/lux-queue-state")
      return { object: { sha: current } };
    if (path.startsWith("/contents/state.json"))
      return {
        content: Buffer.from(
          JSON.stringify({ version: 1, entries: [] }),
        ).toString("base64"),
      };
    if (method !== "GET") writes.push(path);
    if (path === "/git/commits/old") return { tree: { sha: "tree" } };
    if (path === "/git/trees") return { sha: "next-tree" };
    if (path === "/git/commits") return { sha: "next" };
    if (path === "/git/refs/heads/lux-queue-state") {
      current = "next";
      return {};
    }
    throw Error(path);
  };
  const state = await cloud.load();
  await cloud.save(state);
  assert.deepEqual(
    writes,
    [],
    "An unchanged status update makes no write requests",
  );
  state.entries.push({ number: 1 });
  await cloud.save(state);
  assert.equal(
    writes.length,
    3,
    "A state change creates a guarded tree and commit",
  );
  await cloud.save(state);
  assert.equal(writes.length, 3, "A saved change is not written twice");
  current = "someone-elses-commit";
  await assert.rejects(cloud.save(state), /Queue state changed/);
  assert.equal(writes.length, 3);
});

test("release notifications finish while the ref still shows the previous commit", async () => {
  const cloud = new GithubQueue();
  cloud.parent = "old";
  const entries = [1, 2, 3].map((number) => ({
    number,
    head: String(number),
    checkId: number,
  }));
  const state = {
    entries,
    release: { owner: "1", prs: [1, 2, 3], heads: ["1", "2", "3"] },
  };
  const checks: string[] = [];
  cloud.api = async (path, method = "GET") => {
    if (path === "/git/ref/heads/lux-queue-state")
      return { object: { sha: "old" } };
    if (path === "/git/commits/old") return { tree: { sha: "tree" } };
    if (path === "/git/trees") return { sha: "next-tree" };
    if (path === "/git/commits") return { sha: "next" };
    if (path === "/git/refs/heads/lux-queue-state") return {};
    if (method === "PATCH" && path.startsWith("/check-runs/")) {
      checks.push(path);
      return {};
    }
    throw Error(path);
  };
  await new Queue(cloud, state).finishRelease("1", true, true);
  assert.equal(cloud.parent, "next");
  assert.deepEqual(checks, ["/check-runs/1", "/check-runs/2", "/check-runs/3"]);
});

test("a new check ID is saved before the controller returns", async () => {
  const cloud = new GithubQueue();
  cloud.api = async () => ({ id: 123 });
  let saved;
  cloud.save = async (state) => {
    saved = state.entries[0].checkId;
  };
  const entry = { number: 1, head: "head" };
  await new Queue(cloud, { entries: [entry] }).notify(
    entry,
    "queued",
    "Waiting",
  );
  assert.equal(saved, 123);
});

test("the queue authenticates as its app with repository-scoped permissions", async () => {
  const before = globalThis.fetch;
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const paths: string[] = [];
  globalThis.fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const data = options?.body ? JSON.parse(String(options.body)) : {};
    if (path.endsWith("/access_tokens")) {
      assert.deepEqual(data.repositories, ["lux"]);
      assert.equal(data.permissions.administration, undefined);
      return Response.json({ token: "installation-token" });
    }
    assert.equal(
      (options?.headers as Record<string, string> | undefined)?.authorization,
      "Bearer installation-token",
    );
    if (path.endsWith("/git/ref/heads/lux-queue-state"))
      return Response.json({ object: { sha: "old" } });
    if (path.includes("/contents/state.json"))
      return Response.json({
        content: Buffer.from(
          '{"version":1,"entries":[],"release":null,"deployed":null}',
        ).toString("base64"),
      });
    throw Error(path);
  };
  try {
    const cloud = new GithubQueue({
      appId: "1",
      installationId: "2",
      privateKey: key,
    });
    await cloud.load();
    assert(paths.some((p) => p.endsWith("/access_tokens")));
  } finally {
    globalThis.fetch = before;
  }
});

test("an integration retry dispatches a new queue attempt", async () => {
  const cloud = new GithubQueue();
  const calls: object[] = [];
  cloud.api = async (path, method, body) => {
    if (method === "POST") {
      calls.push(body);
      return;
    }
    return {
      workflow_runs: [
        {
          display_title: "Integrate candidate",
          head_branch: "main",
          head_repository: { full_name: "luxagent-dev/lux" },
          id: 1,
          event: "workflow_dispatch",
          status: "completed",
          conclusion: "failure",
        },
      ],
    };
  };
  await cloud.dispatch({
    candidate: { sha: "candidate", tree: "tree" },
    attempts: 2,
  });
  assert.deepEqual(calls, [
    { ref: "main", inputs: { candidate: "candidate", attempt: "2" } },
  ]);
});

test("release dispatch waits for an active run and resumes after completion", async () => {
  const cloud = new GithubQueue();
  let status = "queued";
  const dispatched: unknown[] = [];
  cloud.api = async (_path, method, body) => {
    if (method === "POST") {
      dispatched.push(body);
      return;
    }
    return { workflow_runs: [{ status }] };
  };
  for (status of ["queued", "in_progress", "waiting", "pending", "requested"])
    await cloud.dispatchRelease();
  assert.equal(dispatched.length, 0);
  status = "completed";
  await cloud.dispatchRelease();
  assert.deepEqual(dispatched, [{ ref: "main" }]);
});

test("release lookup errors do not dispatch another run", async () => {
  const cloud = new GithubQueue();
  cloud.api = async (_path, method) => {
    assert.notEqual(method, "POST");
    throw Error("lookup failed");
  };
  await assert.rejects(cloud.dispatchRelease(), /lookup failed/);
});
test("durable queue history still loads when GitHub omits large Contents API bodies", async () => {
  const cloud = new GithubQueue({ readToken: "read" }),
    blob = "d".repeat(40);
  cloud.api = async (path) => {
    if (path.includes("/git/ref/")) return { object: { sha: "state" } };
    if (path.includes("/contents/"))
      return { sha: blob, encoding: "none", content: "" };
    assert.equal(path, `/git/blobs/${blob}`);
    return {
      encoding: "base64",
      content: Buffer.from(
        JSON.stringify({
          version: 1,
          entries: [],
          release: null,
          deployed: null,
        }),
      ).toString("base64"),
    };
  };
  assert.equal((await cloud.load()).version, 1);
});

test("accepted batches remove both owned temporary source branches", async () => {
  const cloud = new GithubQueue(),
    removed: string[] = [];
  cloud.api = async (path, method = "GET") => {
    if (method === "DELETE") {
      removed.push(path);
      return null;
    }
    throw Error(`Unexpected request ${path}`);
  };
  await cloud.cleanupRelease([
    {
      integrationRunId: 1,
      devSha: "b".repeat(40),
      candidate: { sha: "c".repeat(40), branch: "lux-queue/candidate/10" },
    },
  ]);
  assert.deepEqual(removed, [
    "/git/refs/heads/lux-queue/candidate/10",
    "/git/refs/heads/lux-queue/batch/" + "b".repeat(40),
  ]);
});

// Failure cases: GitHub already deleted a merged branch and answers 422, so a
// verified release fails; another 422 is hidden and a branch is left behind.
test("release cleanup accepts a branch GitHub already deleted and no other refusal", async (t) => {
  const cloud = new GithubQueue();
  cloud.token = async () => "test";
  const entries = [
    { devSha: "b".repeat(40), candidate: { sha: "c".repeat(40) } },
  ];
  let message = "Reference does not exist";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${new URL(url).pathname}`);
    return Response.json({ message, status: "422" }, { status: 422 });
  });
  await cloud.cleanupRelease(entries);
  assert.deepEqual(requests, [
    `DELETE /repos/luxagent-dev/lux/git/refs/heads/lux-queue/batch/${"b".repeat(40)}`,
  ]);
  message = "Validation Failed";
  await assert.rejects(cloud.cleanupRelease(entries), /failed \(422\)/);
});

test("a diagnostic validation cannot authorize a production merge", async () => {
  const cloud = new GithubQueue();
  cloud.api = async () => ({
    workflow_runs: [
      {
        display_title: "Validate main candidate",
        head_branch: "main",
        head_repository: { full_name: "luxagent-dev/lux" },
        id: 123,
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "success",
      },
    ],
  });
  assert.equal(
    await cloud.integration({ candidate: { sha: "candidate", tree: "tree" } }),
    null,
  );
});

// Failures: GitHub's list still shows the run as unfinished when its end starts
// the controller, so the release waits for hours; the end of another run counts
// for this one; the end of an earlier attempt hides the attempt that runs now.
test("the event that reports a finished run counts before GitHub's list shows it", async () => {
  const run = {
    display_title: "Integrate candidate",
    head_branch: "main",
    head_repository: { full_name: "luxagent-dev/lux" },
    event: "workflow_dispatch",
    id: 123,
    run_attempt: 2,
    status: "in_progress",
    conclusion: null as string | null,
  };
  const ended = { ...run, status: "completed", conclusion: "success" };
  const status = async (finishedRun?: typeof run) => {
    const cloud = new GithubQueue({ finishedRun });
    cloud.api = async () => ({ workflow_runs: [run] });
    cloud.download = async () => ({
      runId: 123,
      runAttempt: 2,
      sha: "candidate",
      tree: "tree",
    });
    const result = await cloud.integration({
      candidate: { sha: "candidate", tree: "tree" },
    });
    return [result.status, result.conclusion];
  };
  const unfinished = ["in_progress", null];
  assert.deepEqual(await status(), unfinished);
  assert.deepEqual(await status(ended), ["completed", "success"]);
  assert.deepEqual(await status({ ...ended, id: 124 }), unfinished);
  assert.deepEqual(await status({ ...ended, run_attempt: 1 }), unfinished);
});

// Missing artifacts remain an unknown failure; another candidate or attempt
// cannot supply diagnostics for this failed run or authorize a merge.
test("failed integration diagnostics are bound to the exact candidate and attempt", async () => {
  const cloud = new GithubQueue();
  const entry = { candidate: { sha: "candidate", tree: "tree" }, attempts: 2 };
  cloud.artifacts = async () => [
    {
      name: "queue-gate-candidate",
      runId: 123,
      attempt: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-02T00:00:00.000Z",
      size: 1,
      expired: false,
    },
  ];
  cloud.api = async () => ({
    workflow_runs: [
      {
        display_title: "Integrate candidate attempt 2",
        head_branch: "main",
        head_repository: { full_name: "luxagent-dev/lux" },
        event: "workflow_dispatch",
        id: 123,
        run_attempt: 1,
        status: "completed",
        conclusion: "failure",
      },
    ],
  });
  const failure = {
    sourceSha: "candidate",
    runId: "123",
    runAttempt: "1",
    queueAttempt: 2,
    partitions: [{ suite: "unit", shard: 1, kind: "test-failure" }],
  };
  cloud.downloadFiles = async () => ({ "integration-failure.json": failure });
  assert.deepEqual(
    (await cloud.integration(entry)).integrationFailure,
    failure,
  );
  for (const key of [
    "sourceSha",
    "runId",
    "runAttempt",
    "queueAttempt",
  ] as const) {
    cloud.downloadFiles = async () => ({
      "integration-failure.json": { ...failure, [key]: "wrong" },
    });
    await assert.rejects(cloud.integration(entry));
  }
  cloud.downloadFiles = async () => ({});
  assert.equal((await cloud.integration(entry)).integrationFailure, undefined);
});

// Failure cases: a transient tree write strands admitted tests; repeated failures
// retry forever; authorization errors retry; a mutable branch update is repeated.
// Failure cases: GitHub answers a merge with a server error, then refuses the
// repeat because the first attempt still runs, and a checked release fails; a
// repeat merges a changed base; a merge that landed is sent again; a refusal
// that comes first is repeated; the retries never end; the reason is lost.
test("a merge GitHub could not confirm waits and is tried again", async (t) => {
  const merged = { merged: true, sha: "merged" };
  const scenarios = [
    { answers: [502, 405, merged], puts: 3 },
    { answers: [502], landed: true, puts: 1 },
    { answers: [502, 405], moved: true, puts: 1, error: /base changed/ },
    {
      answers: [405],
      puts: 1,
      error: /\(405\)\. Pull Request is not mergeable\.$/,
    },
    { answers: [502, 409], puts: 2, error: /\(409\)/ },
    { answers: [502, 405, 405, 405, 405], puts: 4, error: /\(405\)/ },
  ];
  for (const { answers, landed, moved, puts, error } of scenarios) {
    const cloud = new GithubQueue({ mergeRetryMs: 0 });
    cloud.token = async () => "test";
    let sent = 0;
    const mock = t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname.replace(
          "/repos/luxagent-dev/lux",
          "",
        );
        if (path === "/git/ref/heads/main")
          return Response.json({
            object: { sha: moved && sent ? "other" : "base" },
          });
        if (path === "/git/commits/merged")
          return Response.json({ tree: { sha: "tree" } });
        if (path === "/pulls/1")
          return Response.json({
            merged: Boolean(landed && sent),
            merge_commit_sha: "merged",
          });
        assert.equal(`${init.method} ${path}`, "PUT /pulls/1/merge");
        const answer = answers[sent++]!;
        return typeof answer === "number"
          ? Response.json(
              {
                message:
                  answer === 502
                    ? "Server Error"
                    : "Pull Request is not mergeable",
              },
              { status: answer },
            )
          : Response.json(answer);
      },
    );
    const merging = cloud.merge({ number: 1, head: "head", base: "base" });
    if (error) await assert.rejects(merging, error);
    else assert.deepEqual(await merging, { sha: "merged", tree: "tree" });
    assert.equal(sent, puts);
    mock.mock.restore();
  }
});

test("state writes retry one uncertain immutable tree creation only", async () => {
  for (const mode of ["transient", "persistent", "denied", "branch"] as const) {
    const cloud = new GithubQueue();
    cloud.parent = "old";
    let trees = 0;
    let updates = 0;
    const inputs: unknown[] = [];
    cloud.api = async (path, _method, body) => {
      if (path === "/git/ref/heads/lux-queue-state")
        return { object: { sha: "old" } };
      if (path === "/git/commits/old") return { tree: { sha: "base-tree" } };
      if (path === "/git/trees") {
        trees++;
        inputs.push(body);
        if (mode !== "branch" && (trees === 1 || mode === "persistent"))
          throw Object.assign(Error("tree unavailable"), {
            uncertain: mode !== "denied",
          });
        return { sha: "new-tree" };
      }
      if (path === "/git/commits") return { sha: "next" };
      if (path === "/git/refs/heads/lux-queue-state") {
        updates++;
        if (mode === "branch")
          throw Object.assign(Error("branch unavailable"), { uncertain: true });
        return {};
      }
      throw Error(path);
    };
    const saving = cloud.save({ version: 1, entries: [], release: null });
    if (mode === "transient") {
      await saving;
      assert.equal(cloud.parent, "next");
      assert.deepEqual(inputs[0], inputs[1]);
    } else {
      await assert.rejects(saving, /unavailable/);
      assert.equal(cloud.parent, "old");
    }
    assert.equal(trees, ["transient", "persistent"].includes(mode) ? 2 : 1);
    assert.equal(updates, ["transient", "branch"].includes(mode) ? 1 : 0);
  }
});

// Failure cases: Vercel builds every state update as a preview and fails, because
// the state branch has no app; a state write drops the branch's other files.
test("every queue state commit tells Vercel not to build the state branch", async () => {
  const cloud = new GithubQueue();
  const trees: any[] = [];
  cloud.api = async (path, _method, body) => {
    if (path === "/git/ref/heads/lux-queue-state")
      return { object: { sha: "old" } };
    if (path === "/git/commits/old") return { tree: { sha: "base-tree" } };
    if (path === "/git/trees") {
      trees.push(body);
      return { sha: "new-tree" };
    }
    if (path === "/git/commits") return { sha: "next" };
    if (path === "/git/refs/heads/lux-queue-state") return {};
    throw Error(path);
  };
  cloud.parent = "old";
  await cloud.save({ version: 1, entries: [{ number: 1 }] });
  assert.equal(trees[0].base_tree, "base-tree");
  const files = Object.fromEntries(
    trees[0].tree.map((file: any) => [file.path, file.content]),
  );
  assert.equal(JSON.parse(files["state.json"]).entries[0].number, 1);
  assert.deepEqual(JSON.parse(files["vercel.json"]), {
    git: { deploymentEnabled: false },
  });
});
