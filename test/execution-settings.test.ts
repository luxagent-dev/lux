// Failure cases: invalid execution values, a paid fallback when local is absent,
// changed settings after review, native dispatch of a local run, and lost model
// or execution settings in chat forms and run snapshots.
import test from "node:test";
import assert from "node:assert/strict";
import { agentSchema } from "../src/domain.ts";
import { executionCheck } from "../src/execution-readiness.ts";
import { nativeExecution } from "../src/native-execution.ts";
import { formVersion, parseFormSave } from "../src/agent-settings.ts";
import { agentForm } from "../src/discord-forms.ts";
import { chatAgentOption } from "../src/chat-agent.ts";
import { previewText } from "../src/chat-preview.ts";
import { projectSchema } from "../src/domain.ts";

test("execution and model settings share validation, forms, and chat previews", () => {
  const agent = {
    ...agentSchema.parse({
      projectId: "22222222-2222-4222-8222-222222222222",
      model: "gpt-6-luna",
      execution: "local_worker",
    }),
    id: "11111111-1111-4111-8111-111111111111",
    createdAt: "2026-11-26",
  };
  assert.equal(agent.execution, "local_worker");
  assert(!agentSchema.safeParse({ ...agent, execution: "fallback" }).success);
  const values = { model: "gpt-6-luna", execution: "openai_hosted" };
  const form = {
    section: "model",
    version: formVersion(agent, "model"),
    index: 0,
    values,
  };
  assert.deepEqual(parseFormSave(JSON.stringify(form), agent), values);
  assert.throws(
    () =>
      parseFormSave(JSON.stringify(form), {
        ...agent,
        execution: "openai_hosted",
      }),
    /changed/,
  );
  const savedEnvironment = { ...process.env };
  try {
    process.env.LUX_RUNTIME = "hosted";
    assert(
      !JSON.stringify(agentForm("model", agent).toJSON()).includes(
        "local_worker",
      ),
    );
  } finally {
    process.env = savedEnvironment;
  }
  const project = {
    ...projectSchema.parse({ origin: "https://example.com" }),
    id: agent.projectId,
    createdAt: agent.createdAt,
  };
  const text = previewText(chatAgentOption(agent, project));
  assert.match(text, /GPT-6 Luna/);
  assert.match(text, /Local worker/);
  assert.equal(
    nativeExecution({
      execution: "local_worker",
      snapshot: { agent, project },
    }),
    false,
  );
});

test("local execution reports unavailable runtime without a hosted fallback", () => {
  const saved = { ...process.env };
  try {
    process.env.LUX_RUNTIME = "hosted";
    assert.equal(executionCheck("local_worker").status, "fail");
    assert.equal(executionCheck("openai_hosted").status, "pass");
    process.env.LUX_RUNTIME = "local";
    for (const name of [
      "LUX_LOCAL_INSTANCE",
      "LUX_WORKER_IMAGE",
      "LUX_WORKER_ORIGIN",
      "LUX_WORKER_SECCOMP",
    ])
      delete process.env[name];
    assert.equal(executionCheck("local_worker").status, "fail");
    Object.assign(process.env, {
      LUX_LOCAL_INSTANCE: "lux-local-0123456789abcdef",
      LUX_WORKER_IMAGE: "a".repeat(64),
      LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
      LUX_WORKER_SECCOMP: "/tmp/chromium-seccomp.json",
    });
    assert.equal(executionCheck("local_worker").status, "pass");
  } finally {
    process.env = saved;
  }
});
