// Failures: Mark fixed accepted on a duplicate or closed finding, by a read
// token, or by another account; a repeated Mark fixed resetting the request;
// a check from before the request counting; a deploy checking settled
// requests, other projects, the same request twice, or more than the limit;
// a passing check leaving the finding open; a failing or unfinished check
// closing it; Undo erasing a settled result; the list keeping a settled
// finding under Checking fix; a failed Check now hiding its error.
import { releaseCases } from "../scripts/test-cases.mjs";
import { pickInFindingMenu, pickInRowMenu } from "./findings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import policy from "../ui-policy.json" with { type: "json" };
import {
  checkFixesAfterDeploy,
  DEPLOY_FIX_CHECK_LIMIT,
  settleFixRequests,
} from "../src/fix-request.ts";
import type { Finding } from "../src/domain.ts";
import type { PostgresStore } from "../src/postgres.ts";

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
// Without it, enqueue refuses to start agents, so Check now cannot start a run.
delete process.env.CRON_SECRET;
const output = "test-results/finding-fix-request";
await mkdir(output, { recursive: true });
const checks: string[] = [];
const [first, second] = app.findings as [
  (typeof app.findings)[number],
  (typeof app.findings)[number],
];
const request = (
  method: string,
  path: string,
  data?: unknown,
  token = "write",
) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const markFixed = (id: string, body: unknown = {}, token = "write") =>
  request("POST", `/findings/${id}/fix-request`, body, token);
const detail = async (id: string) =>
  (await (await request("GET", `/findings/${id}/queue`)).json()) as {
    finding: Finding;
    fixStatus?: { state: string; runId?: string };
  };
// Inserts a fix check run as the runner would record it.
const checkRun = async (
  findingId: string,
  state: string,
  createdAt = new Date().toISOString(),
) => {
  const id = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [
      app.owner,
      id,
      JSON.stringify({
        id,
        createdAt,
        state,
        fixCheck: { findingId },
      }),
    ],
  );
  return id;
};
const finishRun = (id: string, status?: "fixed" | "still_failing") =>
  app.pool.query(
    `UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2`,
    [
      app.owner,
      id,
      JSON.stringify({
        state: "completed",
        updatedAt: new Date().toISOString(),
        ...(status
          ? { fixResult: { status, observedAt: new Date().toISOString() } }
          : {}),
      }),
    ],
  );
const fakeStart = async (_store: PostgresStore, finding: Finding) => {
  await checkRun(finding.id, "running");
};
try {
  // Authorization and preconditions.
  assert.equal((await markFixed(first.id, {}, "read")).status, 403);
  assert.equal((await markFixed(first.id, {}, "other")).status, 404);
  assert.equal((await markFixed(first.id, { extra: true })).status, 400);
  const duplicate = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [
      app.owner,
      duplicate,
      JSON.stringify({ ...second, id: duplicate, duplicateOf: second.id }),
    ],
  );
  assert.equal((await markFixed(duplicate)).status, 409);
  await request("PUT", `/findings/${second.id}/queue`, {
    state: "invalid",
    reason: "Expected behavior.",
  });
  assert.equal((await markFixed(second.id)).status, 409);
  await request("PUT", `/findings/${second.id}/queue`, {
    state: "triage",
    reason: "Reopened for the fix test.",
  });

  // A check from before the request does not count.
  const stale = await checkRun(
    first.id,
    "completed",
    new Date(Date.now() - 60_000).toISOString(),
  );
  await finishRun(stale, "fixed");
  assert.equal((await markFixed(first.id)).status, 200);
  const requested = (await app.store.get("finding", first.id)).fixRequest!;
  assert.equal((await markFixed(first.id)).status, 200);
  assert.deepEqual(
    (await app.store.get("finding", first.id)).fixRequest,
    requested,
    "Repeating Mark fixed must not reset the request.",
  );
  assert.equal((await detail(first.id)).fixStatus?.state, "waiting_for_deploy");

  // Check now in this offline fixture cannot start a run; the error is shown.
  assert.equal(
    (await request("POST", `/findings/${first.id}/fix-request/check`, {}))
      .status,
    403,
    "Check now starts a paid run, so it needs the run scope.",
  );
  const failed = await request(
    "POST",
    `/findings/${first.id}/fix-request/check`,
    {},
    "runner",
  );
  assert.equal(failed.status, 503);
  assert.equal((await detail(first.id)).fixStatus?.state, "waiting_for_deploy");
  checks.push(
    "REST: read token 403, other account 404, unknown field 400, duplicate and closed findings 409, idempotent repeat, older checks ignored, Check now needs the run scope, a failed Check now keeps the request waiting.",
  );

  // Deploys: one automatic check per request, only this project, bounded.
  const extra: string[] = [];
  for (let i = 0; i < DEPLOY_FIX_CHECK_LIMIT; i++) {
    const id = randomUUID();
    extra.push(id);
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [
        app.owner,
        id,
        JSON.stringify({
          ...second,
          id,
          fingerprint: `fix-${i}`,
          fixRequest: {
            requestedAt: new Date(Date.now() + i + 1).toISOString(),
            requestedBy: app.reader,
          },
        }),
      ],
    );
  }
  const elsewhere = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [
      app.owner,
      elsewhere,
      JSON.stringify({
        ...second,
        id: elsewhere,
        projectId: randomUUID(),
        fixRequest: {
          requestedAt: new Date().toISOString(),
          requestedBy: app.reader,
        },
      }),
    ],
  );
  const started = await checkFixesAfterDeploy(
    app.store,
    app.project.id,
    "deploy-1",
    fakeStart,
  );
  assert.equal(started.length, DEPLOY_FIX_CHECK_LIMIT);
  assert.equal(started[0], first.id, "Oldest requests are checked first.");
  assert.ok(!started.includes(elsewhere));
  const again = await checkFixesAfterDeploy(
    app.store,
    app.project.id,
    "deploy-2",
    fakeStart,
  );
  assert.deepEqual(
    again,
    [extra.at(-1)],
    "A request gets one automatic check; the rest wait for the next deploy.",
  );
  const firstRun = (await detail(first.id)).fixStatus;
  assert.equal(firstRun?.state, "checking");
  assert.equal(
    (await app.store.get("finding", first.id)).fixRequest?.deploymentId,
    "deploy-1",
  );
  checks.push(
    `Deploy: at most ${DEPLOY_FIX_CHECK_LIMIT} checks per deploy, oldest first, one automatic check per request, other projects untouched.`,
  );

  // Settlement: pass moves to done; still failing and unfinished stay open.
  const runFor = async (id: string) =>
    (
      await app.pool.query(
        "SELECT id FROM lux_records WHERE owner=$1 AND kind='run' AND data->'fixCheck'->>'findingId'=$2 AND data->>'state'='running'",
        [app.owner, id],
      )
    ).rows[0].id as string;
  await finishRun(await runFor(extra[0]!), "still_failing");
  await finishRun(await runFor(extra[1]!));
  assert.ok((await settleFixRequests()) >= 2);
  assert.equal((await detail(extra[0]!)).fixStatus?.state, "still_broken");
  assert.equal((await detail(extra[1]!)).fixStatus?.state, "check_failed");
  for (const id of extra.slice(0, 2))
    assert.equal(
      (await app.store.get("finding", id)).queueState || "triage",
      "triage",
    );
  // Undo does not erase a settled result.
  await request("DELETE", `/findings/${extra[0]}/fix-request`);
  assert.equal((await detail(extra[0]!)).fixStatus?.state, "still_broken");
  checks.push(
    "Settlement: still failing and unfinished checks settle without closing the finding; Undo keeps settled results.",
  );

  for (const [width, theme] of releaseCases([1440, 390], [
    "dark",
    "light",
  ] as const)) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme: theme,
      reducedMotion: "reduce",
      hasTouch: width === 390,
    });
    await page.addInitScript(
      (mode) =>
        window.addEventListener("DOMContentLoaded", () => {
          document.documentElement.dataset.mode = mode;
          document.documentElement.style.colorScheme = mode;
        }),
      theme,
    );
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const audit = async (state: string) => {
      const report = await checkPage(page, policy);
      const controls = await reviewBoxlessControlContrast(
          page,
          report.findings,
        ),
        measured = new Set(controls.map((p) => p.selector));
      const contrastProof = [
        ...controls,
        ...(await reviewUnmeasuredContrast(
          page,
          report.findings.filter((f) => !measured.has(f.selector)),
        )),
      ];
      for (const item of contrastProof) measured.add(item.selector);
      await writeFile(
        `${output}/${width}-${theme}-${state}.json`,
        JSON.stringify({ ...report, contrastProof }, null, 2),
      );
      assert.deepEqual(
        report.findings.filter((f) => !measured.has(f.selector)),
        [],
        state,
      );
      await page.screenshot({
        path: `${output}/${width}-${theme}-${state}.png`,
        fullPage: true,
      });
    };
    // Waiting: Mark fixed from the list, then Undo and Check now on the page.
    await page.goto(app.origin + "/#findings");
    const row = page.locator(`[data-finding-id="${second.id}"]`);
    await row.waitFor();
    if (width === 1440) await pickInRowMenu(page, row, "Mark fixed");
    else {
      // Nothing hovers on touch, so the finding's own menu holds it.
      await row.getByRole("link", { name: second.title }).click();
      await pickInFindingMenu(page, "Mark fixed");
      await page.getByRole("region", { name: "Fix check" }).waitFor();
      await page.goto(app.origin + "/#findings");
    }
    await row.getByRole("img", { name: "Checking fix", exact: true }).waitFor();
    await audit("list");
    await page.goto(app.origin + `/#finding/${second.id}`);
    const block = page.getByRole("region", { name: "Fix check" });
    await block.getByText("Manual check", { exact: true }).waitFor();
    await block
      .getByText("No deploys are connected to this project, so check it now.")
      .waitFor();
    await block.getByRole("button", { name: "Check now" }).click();
    await block.getByRole("alert").waitFor();
    await audit("waiting");
    await block.getByRole("button", { name: "Undo" }).click();
    await block.waitFor({ state: "detached" });
    assert.equal(
      (await app.store.get("finding", second.id)).fixRequest,
      undefined,
    );
    // Checking, then a confirmed fix moves the finding to done.
    await pickInFindingMenu(page, "Mark fixed");
    await block.getByText("Manual check", { exact: true }).waitFor();
    const pending = (await app.store.get("finding", second.id)).fixRequest!;
    await app.store.update("finding", second.id, {
      fixRequest: { ...pending, checkUnavailable: true },
    });
    await page.reload();
    await block
      .getByText("Verification unavailable", { exact: true })
      .waitFor();
    await block.getByText("Start a check to confirm the fix.").waitFor();
    assert(await block.getByRole("button", { name: "Check now" }).isEnabled());
    await app.store.update("finding", second.id, { fixRequest: pending });
    const run = await checkRun(second.id, "running");
    await page.reload();
    await block.getByText("Checking the fix").waitFor();
    assert.equal(
      await block
        .getByRole("link", { name: "Watch live" })
        .getAttribute("href"),
      `#run/${run}`,
    );
    await audit("checking");
    await finishRun(run, "fixed");
    await settleFixRequests();
    await page.reload();
    await block.getByText("Fixed", { exact: true }).waitFor();
    const settled = await app.store.get("finding", second.id);
    assert.equal(settled.queueState, "fixed");
    assert.equal(settled.fixRequest?.outcome, "passed");
    await audit("fixed");
    await page.goto(app.origin + "/#findings");
    // Its row leaves the list of open findings.
    await page.locator("[data-inbox-ready]").waitFor();
    await page.locator(`[data-finding-id="${second.id}"]`).waitFor({
      state: "detached",
    });
    assert.deepEqual(errors, []);
    checks.push(
      `${width}px ${theme}: Mark fixed from the list, waiting block with a visible Check now error, Undo, checking with Watch live, settled pass moves to Fixed.`,
    );
    // Reset for the next viewport.
    await request("PUT", `/findings/${second.id}/queue`, {
      state: "triage",
      reason: "Next viewport.",
    });
    await app.store.update("finding", second.id, { fixRequest: undefined });
    await page.close();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_TEST_DATABASE_URL=… node scripts/test-suite.mjs browser test/finding-fix-request-browser.ts",
        source:
          "Browser and REST -> production handlers -> PostgreSQL. Fix check runs are recorded directly; deploys use the production selection with a recorded start. No paid providers.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
}
