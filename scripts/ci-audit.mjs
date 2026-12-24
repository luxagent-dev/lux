import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { repository } from "../src/repository.ts";

const directory = resolve(process.argv[2] || "test-results/ci-audit");
await mkdir(directory, { recursive: true });
const api = (path) =>
  JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    }),
  );
const runs = [];
for (const page of [1, 2]) {
  runs.push(
    ...api(`repos/${repository}/actions/runs?per_page=100&page=${page}`)
      .workflow_runs,
  );
}
runs.splice(150);
let next = 0;
const records = [];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < runs.length) {
      const run = runs[next++];
      const file = resolve(directory, `${run.id}.json`);
      let response;
      try {
        response = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (!response) {
        response = api(
          `repos/${repository}/actions/runs/${run.id}/jobs?per_page=100&filter=all`,
        );
        await writeFile(file, JSON.stringify(response, null, 2) + "\n");
      }
      if (response.total_count > 100)
        throw new Error(`Run ${run.id} requires paginated jobs`);
      for (const job of response.jobs) {
        const executed = job.steps.length > 0;
        const observedAt = new Date().toISOString();
        const finished = job.completed_at || observedAt;
        const seconds = (start, end) =>
          Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000);
        let setup = 0,
          running = 0;
        for (const step of job.steps) {
          if (!step.started_at || !step.completed_at) continue;
          const duration = seconds(step.started_at, step.completed_at);
          if (
            /checkout|setup-|set up|install|restore|dependencies|browser.tools|npm ci|bun install|save the chromium/i.test(
              step.name,
            )
          )
            setup += duration;
          else running += duration;
        }
        records.push({
          run: run.id,
          workflow: run.path,
          event: run.event,
          job: job.name,
          runner: job.runner_name,
          labels: job.labels,
          executed,
          censored: !job.completed_at,
          conclusion: job.conclusion,
          waiting: seconds(
            run.created_at,
            executed ? job.started_at : finished,
          ),
          setup,
          running,
        });
      }
    }
  }),
);
const percentile = (values, p) =>
  values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const groups = Object.groupBy(
  records.filter((row) => !row.censored),
  (row) =>
    `${row.workflow}: ${row.event}: ${row.job}: ${row.executed ? "executed" : "not run"}`,
);
const summary = Object.fromEntries(
  Object.entries(groups).map(([key, rows]) => [
    key,
    {
      jobs: rows.length,
      ...Object.fromEntries(
        ["waiting", "setup", "running"].map((bucket) => [
          bucket,
          {
            p50: percentile(
              rows.map((row) => row[bucket]),
              0.5,
            ),
            p95: percentile(
              rows.map((row) => row[bucket]),
              0.95,
            ),
          },
        ]),
      ),
    },
  ]),
);
await writeFile(
  resolve(directory, "audit.json"),
  JSON.stringify(
    {
      collectedAt: new Date().toISOString(),
      runs: runs.length,
      records,
      summary,
    },
    null,
    2,
  ) + "\n",
);
console.log(JSON.stringify(summary, null, 2));
