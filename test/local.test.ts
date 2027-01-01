import assert from "node:assert/strict";
import { test } from "node:test";
import {
  localRuntime,
  localControlOrigin,
  localTargetHostname,
} from "../src/runtime.ts";
import { remoteConnection } from "../src/remote.ts";
import { hostedProject } from "../src/customer-lifecycle.ts";
import { workerHost } from "../src/worker-host.ts";
import { localEnvironment } from "../scripts/local.ts";

test("local infrastructure cannot weaken hosted transport or select production resources", async () => {
  const saved = { ...process.env };
  try {
    delete process.env.LUX_RUNTIME;
    delete process.env.LUX_TEST_TRANSPORT;
    assert.equal(localRuntime(), false);
    assert.throws(
      () =>
        remoteConnection(
          "http://host.containers.internal:3100",
          "run",
          "token",
        ),
      /HTTPS/,
    );
    assert.throws(
      () =>
        hostedProject({ origin: "http://localhost:4100", allowLocal: true }),
      /private networks/,
    );
    process.env.LUX_RUNTIME = "unexpected";
    assert.throws(localRuntime, /Invalid/);
    process.env.LUX_RUNTIME = "local";
    process.env.VERCEL = "1";
    await assert.rejects(workerHost, /disabled/);
    delete process.env.VERCEL;
    assert.equal(
      localControlOrigin("http://localhost:3100"),
      "http://localhost:3100",
    );
    assert.doesNotThrow(() =>
      remoteConnection("http://host.containers.internal:3100", "run", "token"),
    );
    for (const origin of [
      "http://example.com:3100",
      "http://user@localhost:3100",
      "http://localhost:3100/path",
      "http://localhost",
      "http://127.0.0.1:3100?x=1",
    ])
      assert.throws(() => localControlOrigin(origin));
    delete process.env.LUX_RUN_ID;
    assert.equal(
      localTargetHostname("host.containers.internal", true),
      "127.0.0.1",
    );
    process.env.LUX_RUN_ID = "worker";
    assert.equal(
      localTargetHostname("127.0.0.1", true),
      "host.containers.internal",
    );
    assert.equal(localTargetHostname("127.0.0.1", false), "127.0.0.1");
    delete process.env.LUX_RUN_ID;
    process.env.APP_ORIGIN = "http://localhost:3100";
    process.env.LUX_WORKER_ORIGIN = "http://host.containers.internal:3100";
    for (const origin of [
      process.env.APP_ORIGIN,
      process.env.LUX_WORKER_ORIGIN,
      "http://127.0.0.1:3100",
      "http://[::1]:3100",
      "http://host.containers.internal:4100",
    ]) {
      const project = hostedProject({
        origin,
        allowLocal: true,
        mcps: [{ name: "self", url: origin + "/mcp", tools: [] }],
      });
      assert.equal(project.origin, origin);
      assert.equal(project.allowLocal, true);
      assert.equal(project.mcps[0]!.url, origin + "/mcp");
    }
    process.env.LUX_RUNTIME = "hosted";
    process.env.APP_ORIGIN = "https://lux.example.test";
    process.env.LUX_WORKER_ORIGIN = "https://worker.example.test";
    for (const origin of [
      process.env.APP_ORIGIN,
      process.env.LUX_WORKER_ORIGIN,
    ]) {
      assert.equal(hostedProject({ origin }).origin, origin);
      assert.equal(
        hostedProject({
          origin,
          mcps: [{ name: "self", url: origin + "/mcp", tools: [] }],
        }).mcps.length,
        1,
      );
      assert.throws(
        () => hostedProject({ origin, allowLocal: true }),
        /private networks/,
      );
    }
    process.env.LUX_RUNTIME = "local";
    Object.assign(process.env, {
      DATABASE_URL: "postgresql://production/db",
      OPENAI_API_KEY: "platform",
      LUX_QA_GITHUB_TOKEN: "offline-publisher",
      LUX_QA_APPROVERS: "synthetic-approvers",
      AWS_SECRET_ACCESS_KEY: "production",
    });
    const env = localEnvironment({
      instance: "lux-local-0123456789abcdef",
      appPort: 3100,
      databasePort: 54321,
      storagePort: 59000,
      password: "local",
      encryptionKey: "local",
      csrf: "local",
      cron: "local",
      storageKey: "local",
    });
    assert(!Object.keys(env).some((name) => name.startsWith("LUX_QA_")));
    assert.equal(env.OPENAI_API_KEY, "");
    assert.equal(env.AWS_SECRET_ACCESS_KEY, "local");
    assert.equal(new URL(env.DATABASE_URL).hostname, "127.0.0.1");
    assert.equal(env.LUX_MAX_MACHINES, "2");
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
