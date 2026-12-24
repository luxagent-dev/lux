// Failures: a stranger's first run starts without a person; trust never ends,
// or each automatic approval extends it; a run that never started counts as
// approval; one person's approval covers another person; a trusted person's
// change to the workflows runs unseen; a newer commit is approved on the
// strength of files read from an older one; or one bad run stops the others.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const DAY = 86_400_000;
const now = Date.now();
let next = 1;
const run = (login: string, days: number, conclusion: string, head = "a") => ({
  id: next++,
  actor: { login },
  created_at: new Date(now - days * DAY).toISOString(),
  status: "completed",
  conclusion,
  head_sha: head,
  head_branch: "fix",
  head_repository: { full_name: `${login}/lux`, owner: { login } },
});

async function approve(
  runs: ReturnType<typeof run>[],
  { files = ["src/a.ts"], head = "a", broken = 0 } = {},
) {
  const approved: number[] = [];
  const server = createServer((request, response) => {
    const url = request.url!;
    const id = Number(/runs\/(\d+)\/approve/.exec(url)?.[1]);
    response.setHeader("content-type", "application/json");
    if (request.method === "POST") {
      if (id === broken) response.statusCode = 500;
      else approved.push(id);
      return response.end("{}");
    }
    if (url.includes("/files"))
      return response.end(
        JSON.stringify(files.map((filename) => ({ filename }))),
      );
    if (url.includes("/pulls"))
      return response.end(
        JSON.stringify([
          { number: 7, changed_files: files.length, head: { sha: head } },
        ]),
      );
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
    response.end(JSON.stringify({ workflow_runs: page === 1 ? runs : [] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const result = promisify(execFile)(
      process.execPath,
      [resolve("scripts/ci-trust.mjs")],
      {
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          GITHUB_API_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GH_TOKEN: "test",
        },
        timeout: 20_000,
      },
    );
    if (broken) await assert.rejects(result);
    else await result;
    return approved;
  } finally {
    server.close();
  }
}

test("a person approves the first run, and trust lasts 30 days from it", async () => {
  const waiting = () => run("sam", 0, "action_required");
  assert.deepEqual(await approve([waiting()]), [], "first run");
  const second = waiting();
  assert.deepEqual(await approve([second, run("sam", 29, "failure")]), [
    second.id,
  ]);
  assert.deepEqual(
    await approve([
      waiting(),
      run("sam", 2, "success"),
      run("sam", 15, "success"),
      run("sam", 31, "success"),
    ]),
    [],
    "automatic approvals do not extend trust",
  );
  const renewed = waiting();
  assert.deepEqual(
    await approve([
      renewed,
      run("sam", 3, "success"),
      run("sam", 40, "success"),
    ]),
    [renewed.id],
    "a person approved again after trust ended",
  );
});
test("only a run that started, by the same person, counts", async () => {
  for (const other of [
    run("sam", 5, "action_required"),
    run("sam", 5, "cancelled"),
    run("sam", 5, "startup_failure"),
    run("alex", 5, "success"),
  ])
    assert.deepEqual(
      await approve([run("sam", 0, "action_required"), other]),
      [],
    );
});
test("workflow changes and outdated commits wait for a person", async () => {
  const runs = () => [
    run("sam", 0, "action_required"),
    run("sam", 5, "success"),
  ];
  assert.deepEqual(
    await approve(runs(), { files: ["src/a.ts", ".github/workflows/x.yml"] }),
    [],
  );
  assert.deepEqual(await approve(runs(), { head: "b" }), []);
});
test("one failed approval is reported and does not stop the others", async () => {
  const first = run("sam", 0, "action_required");
  const second = run("sam", 0, "action_required");
  assert.deepEqual(
    await approve([first, second, run("sam", 5, "success")], {
      broken: first.id,
    }),
    [second.id],
  );
});
