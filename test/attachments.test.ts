import {
  MAX_SCREENSHOT_BYTES,
  RUN_SCREENSHOT_BUDGET_BYTES,
} from "../src/screenshot-budget.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createLux } from "./local-server.ts";
import { createTarget } from "./target.ts";
import {
  agentSchema,
  projectSchema,
  evidenceSummary,
  evidenceText,
} from "../src/domain.ts";
import {
  findingReport,
  saveAttachments,
  screenshotSchema,
  redactEvidence,
} from "../src/finding-report.ts";

// A private capture and report use the real local routes and Chromium, without model calls.
test("finding attachments preserve private evidence and expose only selected fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-attachments-"));
  const target = await createTarget();
  const app = await createLux({ directory, port: 0, worker: false });
  try {
    const project = app.store.insert(
      "project",
      projectSchema.parse({
        name: "Test",
        origin: target.origin,
        allowLocal: true,
      }),
    );
    const agent = app.store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Test",
        task: "Check login",
        rules: [{ path: "/login", methods: ["GET"] }],
      }),
    );
    const run = await app.runner.startRun(agent.id);
    const active = app.store.update("run", run.id, { state: "running" });
    await app.runner.executor.browserAction(active, {
      identity: "test",
      action: "navigate",
      url: "/login",
    });
    const { page } = await app.runner.executor.page(active, "test");
    await page.locator("#email").fill("first-private@example.test");
    await page.locator("#password").fill("first-private-password");
    const shot = await app.runner.executor.browserAction(active, {
      identity: "test",
      action: "screenshot",
    });
    const image = screenshotSchema.parse(shot.observation.screenshot);
    assert(Buffer.from(image.data, "base64").length <= MAX_SCREENSHOT_BYTES);
    await page.locator("#password").fill("second-private-password");
    const secondShot = await app.runner.executor.browserAction(active, {
      identity: "test",
      action: "screenshot",
    });
    assert.equal(
      app.store.screenshotBytes(run.id),
      2 * Buffer.from(image.data, "base64").length,
    );
    assert.equal(
      screenshotSchema.parse(secondShot.observation.screenshot).data,
      image.data,
      "A password must not change screenshot pixels.",
    );
    await page.locator("#email").fill("second-visible@example.test");
    const readable = await app.runner.executor.browserAction(active, {
      identity: "test",
      action: "screenshot",
    });
    assert.notEqual(
      screenshotSchema.parse(readable.observation.screenshot).data,
      image.data,
      "Ordinary form text stays readable in screenshots.",
    );
    assert.equal(evidenceSummary(shot).observation.screenshot, undefined);
    assert.equal(evidenceSummary(shot).observation.hasScreenshot, true);
    assert.equal(evidenceText(shot).observation.screenshot, undefined);
    assert.deepEqual(
      redactEvidence(shot, [image.data.slice(5, 8)]).observation.screenshot,
      image,
    );
    const inspected = await app.runner.tool(active, "inspect_run", {});
    assert(!JSON.stringify(inspected).includes(image.data));
    assert.equal(
      screenshotSchema.safeParse({
        ...image,
        data: "/9j/" + "A".repeat(2_700_000),
      }).success,
      false,
    );
    const large = {
      ...shot,
      observation: {
        ...shot.observation,
        screenshot: {
          mediaType: "image/jpeg" as const,
          data: "/9j/" + "A".repeat(2_600_000),
        },
      },
    };
    while (app.store.screenshotBytes(run.id) < RUN_SCREENSHOT_BUDGET_BYTES)
      app.store.insert("evidence", large);
    await assert.rejects(
      app.runner.executor.browserAction(active, {
        identity: "test",
        action: "screenshot",
      }),
      /25 MB screenshot budget/,
    );
    const network = app.store.insert("evidence", {
      runId: run.id,
      contextId: randomUUID(),
      phase: "explore",
      kind: "http",
      action: {
        method: "POST",
        headers: { authorization: "raw-header" },
        body: "private-request",
      },
      observation: {
        url: "https://user:pass@example.test/login?private=secret#fragment",
        status: 200,
        body: "private-response",
      },
    });
    const finding = app.store.insert("finding", {
      runId: run.id,
      projectId: project.id,
      title: "Login response",
      severity: "medium",
      surface: "/login",
      expected: "401",
      actual: "200",
      basis: "Login rule",
      steps: "Send invalid credentials",
      status: "confirmed",
      evidenceIds: [network.id],
      assertion: { field: "status", operator: "equals", value: 401 },
      fingerprint: "test",
    });
    assert.deepEqual(
      (await findingReport(app.store, finding.id)).attachments,
      [],
    );
    const state = await (await fetch(app.origin + "/api/state")).json();
    const put = (attachments: unknown[], csrf = state.csrf) =>
      fetch(`${app.origin}/api/findings/${finding.id}/attachments`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-lux-csrf": csrf },
        body: JSON.stringify({ attachments }),
      });
    const selected = [
      { evidenceId: shot.id, kind: "screenshot" },
      { evidenceId: network.id, kind: "network" },
    ];
    assert.equal((await put(selected, "wrong")).status, 403);
    assert.equal((await put(selected)).status, 200);
    const response = await fetch(
      `${app.origin}/api/findings/${finding.id}/report`,
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
    const report = await response.json();
    assert.equal(report.attachments.length, 2);
    assert.equal(report.attachments[0].data, image.data);
    assert.deepEqual(report.attachments[1], {
      kind: "network",
      evidenceId: network.id,
      capturedAt: network.createdAt,
      method: "POST",
      url: "https://example.test/login",
      status: 200,
    });
    const serialized = JSON.stringify(report);
    for (const value of [
      "raw-header",
      "private-request",
      "private-response",
      "fragment",
      "?private",
      "contextId",
      '"run"',
      '"events"',
    ])
      assert(!serialized.includes(value), value);
    const privateEvidence = await (
      await fetch(`${app.origin}/api/evidence/${network.id}`)
    ).json();
    assert.equal(privateEvidence.observation.body, "private-response");
    const preview = await fetch(
      `${app.origin}/api/evidence/${shot.id}/screenshot`,
    );
    assert.equal(preview.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(
      Buffer.from(await preview.arrayBuffer()),
      Buffer.from(image.data, "base64"),
    );
    assert.equal((await put([selected[0], selected[0]])).status, 400);
    assert.equal(
      (await put(Array.from({ length: 11 }, () => selected[0]))).status,
      400,
    );
    assert.equal(
      (await put([{ evidenceId: shot.id, kind: "network" }])).status,
      400,
    );
    assert.equal(
      (await put([{ evidenceId: network.id, kind: "screenshot" }])).status,
      400,
    );
    const foreign = app.store.insert("evidence", {
      ...network,
      runId: randomUUID(),
    });
    await assert.rejects(
      saveAttachments(app.store, finding.id, {
        attachments: [{ evidenceId: foreign.id, kind: "network" }],
      }),
      /outside/,
    );
    assert.deepEqual(
      app.store.get("finding", finding.id).reportAttachments,
      selected,
    );
    assert.equal((await put([])).status, 200);
    assert.deepEqual(
      (await findingReport(app.store, finding.id)).attachments,
      [],
    );
  } finally {
    await app.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});
