// Failure cases: approving a plan again, or saving a form whose answer was lost,
// makes a second agent that costs as much as the first; two different requests
// share one agent; a name or a task that Lux wrote stays when the agent reads
// other code or tests an app; an edit renames what a person named; a list of
// GitHub repositories hides why GitHub refused it.
// Real handlers and PostgreSQL; sign-in and GitHub are synthetic.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { publicGithub } from "./public-github.ts";
import { github as githubApi } from "../src/github-deployments.ts";
import { DEFAULT_TEST, INVESTIGATION_TASK } from "../src/test-defaults.ts";
import * as z from "zod";

const f = await enterpriseFixture("repository-agents");
const github = publicGithub({ "acme/shop": ["main", "next"] });
const user = `user_repository_${randomUUID().slice(0, 8)}`;
const call = (path: string, method = "GET", body?: unknown, key?: string) =>
  f.call(
    user,
    path,
    method,
    body,
    undefined,
    undefined,
    key ? { "idempotency-key": key } : {},
  );
const saved = async (path: string, method: string, body: unknown) => {
  const { status, data } = await call(path, method, body);
  assert(status < 300, JSON.stringify(data));
  return data;
};
const agents = async () =>
  (await call("/state")).data.agents as { id: string; name: string }[];
const at = "https://github.com/acme/shop";

try {
  // A plan that is approved again is the same agent, also after another agent
  // took its name.
  const approve = async (prompt: string, changes: object = {}) => {
    const plan = await saved("/quickstart/plan", "POST", { prompt });
    const { agent } = await saved("/quickstart/approve", "POST", {
      project: plan.project,
      agent: { ...plan.agent, ...changes },
      credentials: [],
    });
    return agent;
  };
  const next = await approve(`${at}/tree/next`);
  assert.equal(next.name, "acme/shop (next)");
  for (let again = 0; again < 2; again++)
    assert.equal((await approve(`${at}/tree/next`)).id, next.id);
  const tax = await approve(`${at}/tree/next Look at the taxes.`);
  assert.equal(tax.name, "acme/shop (next) 2");
  assert.equal(
    (await approve(`${at}/tree/next Look at the taxes.`)).id,
    tax.id,
  );
  const main = await approve(at);
  assert.equal(main.name, "acme/shop");
  assert.equal((await approve(at)).id, main.id);
  assert.notEqual((await approve(at, { name: "Nightly" })).id, main.id);
  assert.equal((await agents()).length, 4);

  // The same form sent twice, because its first answer never arrived.
  const form = {
    project: { origin: at },
    reuseProject: true,
    agent: { cronExpression: "0 9 * * *", scheduleTimeZone: "UTC" },
  };
  const key = randomUUID();
  const first = await call("/setup", "POST", form, key);
  const second = await call("/setup", "POST", form, key);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(second.data.agent.id, first.data.agent.id);
  assert.equal((await agents()).length, 5);

  // What Lux wrote follows the code that the agent reads.
  const edit = (id: string, body: object) =>
    saved(`/agents/${id}`, "PATCH", body);
  assert.equal((await edit(next.id, { maxMinutes: 30 })).name, next.name);
  assert.equal((await edit(tax.id, { maxMinutes: 30 })).name, tax.name);
  const cleared = await edit(next.id, { branch: null });
  assert.equal(cleared.name, "acme/shop 3");
  assert.equal(
    (await edit(next.id, { branch: "next" })).name,
    "acme/shop (next)",
  );
  const own = await edit(tax.id, { name: "Taxes", branch: null });
  assert.equal(own.name, "Taxes");
  assert.equal((await edit(tax.id, { branch: "next" })).name, "Taxes");

  // Replacing an agent without a name or a task is like a new one.
  const replaced = await saved(`/agents/${next.id}`, "PUT", {
    projectId: next.projectId,
    branch: "next",
  });
  assert.equal(replaced.name, "acme/shop (next)");
  assert.equal(replaced.task, INVESTIGATION_TASK);

  // An app is not code to read, and code is not an app to use.
  const app = await saved("/projects", "POST", {
    origin: "https://staging.example.com",
  });
  const moved = await edit(next.id, { projectId: app.id });
  assert.equal(moved.name, "staging.example.com");
  assert.equal(moved.task, DEFAULT_TEST.task);
  assert.equal(moved.branch ?? null, null);
  const kept = await edit(tax.id, { projectId: app.id });
  assert.deepEqual([kept.name, kept.task], ["Taxes", "Look at the taxes."]);
  const hunt = await saved("/agents", "POST", { projectId: app.id });
  const reader = await edit(hunt.id, { projectId: next.projectId });
  assert.match(reader.name, /^acme\/shop( \d+)?$/);
  assert.equal(reader.task, INVESTIGATION_TASK);

  // GitHub's limits say when to try again. A refusal says where to look.
  const transport = globalThis.fetch;
  try {
    const reset = String(Math.floor(Date.now() / 1000) + 1500);
    for (const [status, headers, body, message, refused] of [
      [429, { "retry-after": "30" }, "", /in a minute\.$/, 429],
      [
        403,
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset },
        "",
        /limiting requests from Lux\. Try again in 25 minutes\.$/,
        429,
      ],
      [403, {}, "You have exceeded a secondary rate limit.", /a minute/, 429],
      [403, {}, "Resource not accessible", /^GitHub refused access/, 409],
      [500, {}, "", /could not verify/, 502],
    ] as const) {
      globalThis.fetch = async () =>
        Response.json({ message: body }, { status, headers });
      await assert.rejects(githubApi(z.unknown(), "/user", "token"), {
        message,
        status: refused,
      });
    }
  } finally {
    globalThis.fetch = transport;
  }
  console.log("Repository agents passed.");
} finally {
  github.restore();
  await f.close();
}
