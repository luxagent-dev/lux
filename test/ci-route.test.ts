// Failures: an idle Mac mini is skipped; a check joins a line that already has
// one waiting; a check that is stuck keeps later ones behind it; an offline Mac
// mini collects every check; this run, a finished run, or another workflow's job
// counts as work ahead; a GitHub API failure stops the check instead of using
// the Mac mini; a setting that names another machine is ignored; a check runs
// beside a release's tests, which slows both; or a finished release sends checks away.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";

const now = Date.now();
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
const job = (status: string, seconds: number, label = "lux-mini-feedback") => ({
  status,
  labels: [label],
  created_at: ago(seconds + 2),
  started_at: ago(seconds),
});
const run = (id: number, status = "in_progress") => ({ id, status });

async function route(
  runs: { id: number; status: string }[],
  jobs: Record<number, ReturnType<typeof job>[]>,
  env: Record<string, string> = {},
  releases: { id: number; status: string }[] = [],
) {
  const server = createServer((request, response) => {
    const id = /runs\/(\d+)\/jobs/.exec(request.url!)?.[1];
    response.setHeader("content-type", "application/json");
    if (env.BROKEN) response.statusCode = 503;
    response.end(
      JSON.stringify(
        id
          ? { jobs: jobs[Number(id)] ?? [] }
          : {
              workflow_runs: request.url!.includes("/queue-integration.yml/")
                ? releases
                : runs,
            },
      ),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const directory = await mkdtemp(join(tmpdir(), "lux-ci-route-"));
  const output = join(directory, "output");
  try {
    await promisify(execFile)(
      process.execPath,
      [resolve("scripts/ci-route.mjs")],
      {
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          GITHUB_API_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_RUN_ID: "1",
          GITHUB_OUTPUT: output,
          GH_TOKEN: "test",
          ...env,
        },
        timeout: 20_000,
      },
    );
    return /^runner=(.+)$/m.exec(await readFile(output, "utf8"))![1];
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const MINI = "lux-mini-feedback";
const GITHUB = "ubuntu-24.04";

test("pull request checks use the Mac mini unless it has a line", async () => {
  assert.equal(await route([], {}), MINI, "idle");
  assert.equal(
    await route([run(2)], { 2: [job("in_progress", 40)] }),
    MINI,
    "one running",
  );
  assert.equal(
    await route([run(2), run(3, "queued")], {
      2: [job("in_progress", 40)],
      3: [job("queued", 5)],
    }),
    GITHUB,
    "one waiting",
  );
  assert.equal(
    await route([run(2)], { 2: [job("in_progress", 400)] }),
    GITHUB,
    "one stuck",
  );
  assert.equal(
    await route([run(2, "queued")], { 2: [job("queued", 3600)] }),
    GITHUB,
    "the Mac mini is offline",
  );
});
test("only other unfinished work on the Mac mini counts as a line", async () => {
  assert.equal(
    await route([run(1), run(2, "completed"), run(3)], {
      1: [job("queued", 5)],
      2: [job("queued", 5)],
      3: [job("queued", 5, GITHUB), job("completed", 5)],
    }),
    MINI,
  );
});
test("checks leave the Mac mini to a release that is being tested", async () => {
  assert.equal(await route([], {}, {}, [run(9)]), GITHUB, "being tested");
  assert.equal(
    await route([], {}, {}, [run(9, "queued")]),
    GITHUB,
    "about to be tested",
  );
  assert.equal(
    await route([], {}, {}, [run(9, "completed"), run(8, "completed")]),
    MINI,
    "finished",
  );
});
test("a GitHub failure falls back to the Mac mini, and a setting wins", async () => {
  assert.equal(await route([], {}, { BROKEN: "1" }), MINI);
  assert.equal(await route([], {}, { FEEDBACK_RUNNER: GITHUB }), GITHUB);
});

test("the workflow keeps the selected machine when routing gives no answer", async () => {
  const { jobs } = parse(await readFile(".github/workflows/check.yml", "utf8"));
  const selection = "vars.LUX_FEEDBACK_RUNNER || 'ubuntu-24.04'";
  const step = jobs.route.steps.find(
    (item: { id?: string }) => item.id === "route",
  );
  assert.equal(
    jobs.route.if,
    "github.server_url == 'https://github.com' && github.event_name == 'pull_request' && vars.LUX_FEEDBACK_RUNNER == 'lux-mini-feedback'",
  );
  assert.equal(step.env.FEEDBACK_RUNNER, "${{ " + selection + " }}");
  assert(
    jobs.validation["runs-on"].endsWith(
      "needs.route.outputs.runner || " + selection + " }}",
    ),
  );
  assert.equal(jobs.validation.needs, "route");
  assert.equal(jobs.validation.if, "${{ !cancelled() }}");
});
