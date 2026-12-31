// Preloaded only by the admin browser test. Production has no switch.
// Answers Lux's reads of its own release checks on GitHub, so the test makes
// no external calls. LUX_TEST_GITHUB_STATE names a JSON file:
// {"mode":"ok"|"refused","runs":[workflow runs],"jobs":{"<run id>":[jobs]}}.
// Every request path is added to <that file>.log.
import { appendFileSync, readFileSync } from "node:fs";

const originalFetch = globalThis.fetch;
const file = process.env.LUX_TEST_GITHUB_STATE!;
globalThis.fetch = async (input, init) => {
  const url = new URL(new Request(input, init).url);
  if (url.hostname !== "api.github.com") return originalFetch(input, init);
  appendFileSync(`${file}.log`, `${url.pathname}\n`);
  const state = JSON.parse(readFileSync(file, "utf8"));
  if (state.mode === "refused")
    return Response.json(
      { message: "API rate limit exceeded" },
      { status: 403, headers: { "x-ratelimit-remaining": "0" } },
    );
  const actions = "/repos/luxagent-dev/lux/actions";
  if (url.pathname === `${actions}/workflows/queue-integration.yml/runs`)
    return Response.json({
      total_count: state.runs.length,
      workflow_runs: state.runs,
    });
  const id = url.pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
  const jobs = id && state.jobs[id];
  return jobs
    ? Response.json({ total_count: jobs.length, jobs })
    : Response.json({ message: "Not Found" }, { status: 404 });
};
