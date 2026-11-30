import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { HTTP_METHODS } from "../src/scope.ts";
import { createLux } from "./local-server.ts";
import { createTarget } from "./target.ts";

// Failures: safe methods block each other; mixed scopes bypass the write guard;
// queued writes, MCP tools or commands lose protection; a second run for the same
// agent starts; rejected requests save a run; finished runs keep blocking starts.
test("HTTP run admission permits shared reads and preserves conflict guards", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-run-overlap-"));
  const target = await createTarget();
  const lux = await createLux({ directory, port: 0, worker: false });
  const receipt: unknown[] = [];
  try {
    const project = lux.store.insert(
      "project",
      projectSchema.parse({ origin: target.origin, allowLocal: true }),
    );
    const { csrf } = await (await fetch(`${lux.origin}/api/state`)).json();
    for (const method of HTTP_METHODS) {
      const safe = ["GET", "HEAD", "OPTIONS"].includes(method);
      const first = lux.store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: `First ${method}`,
          task: "Check the assigned paths.",
          rules: [{ path: "/*", methods: [method] }],
        }),
      );
      const { id: _id, createdAt: _createdAt, ...input } = first;
      const second = lux.store.insert("agent", {
        ...input,
        name: `Second ${method}`,
        rules: [{ ...first.rules[0]!, path: "/api/*" }],
      });
      const start = (id: string) =>
        fetch(`${lux.origin}/api/agents/${id}/runs`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-lux-csrf": csrf },
          body: "{}",
        });
      const firstResponse = await start(first.id);
      assert.equal(firstResponse.status, 201);
      const firstRun = await firstResponse.json();
      assert.equal(firstRun.state, "queued");
      const conflictStatus = async (id: string) => {
        const response = await fetch(
          `${lux.origin}/api/agents/${id}/preflight`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-lux-csrf": csrf },
            body: "{}",
          },
        );
        assert.equal(response.status, 200);
        const preflight = await response.json();
        return preflight.checks.find(
          (check: { label: string }) => check.label === "Run conflict",
        ).status;
      };
      assert.equal(await conflictStatus(first.id), "fail");
      // Hosted starts wait behind another agent's overlapping run.
      assert.equal(await conflictStatus(second.id), safe ? "pass" : "warning");
      const before = lux.store.list("run").length;
      const response = await start(second.id);
      const result = await response.json();
      assert.equal(response.status, safe ? 201 : 409);
      if (!safe) {
        assert.match(result.error, new RegExp(firstRun.id));
        assert.equal(lux.store.list("run").length, before);
      }
      assert.equal((await start(first.id)).status, 409);
      receipt.push({
        method,
        expected: safe ? 201 : 409,
        actual: response.status,
        result,
      });
      for (const run of lux.store.active())
        lux.store.update("run", run.id, { state: "completed" });
      assert.equal((await start(second.id)).status, 201);
      for (const run of lux.store.active())
        lux.store.update("run", run.id, { state: "completed" });
    }
    for (const shared of [
      { rules: [{ path: "/*", methods: ["GET", "POST"] }] },
      { mcpTools: ["service/write"] },
      {
        software: {
          packages: [{ name: "example", version: "1.0.0" }],
          commands: [
            {
              program: "node",
              prefix: ["check.js"],
              purpose: "Check software",
            },
          ],
        },
      },
    ]) {
      const first = lux.store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Shared side effects",
          task: "Check the assigned paths.",
          rules: [{ path: "/*", methods: ["GET"] }],
          ...shared,
        }),
      );
      const { id: _id, createdAt: _createdAt, ...input } = first;
      const second = lux.store.insert("agent", {
        ...input,
        name: "Conflicting agent",
      });
      await lux.runner.startRun(first.id);
      await assert.rejects(lux.runner.startRun(second.id), /overlap/);
      for (const run of lux.store.active())
        lux.store.update("run", run.id, { state: "completed" });
    }
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/run-overlap.json",
      JSON.stringify(
        {
          command: "node --test test/run-overlap.test.ts",
          environment: "Local HTTP fixture; worker disabled; no paid calls",
          cases: receipt,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await lux.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});
