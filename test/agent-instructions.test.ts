// Failures: missing testing discipline, user instructions replacing the Lux
// policy, credentials embedded in prompts, or hosted sessions losing the policy.
import test from "node:test";
import assert from "node:assert/strict";
import { testingInstructions } from "../src/agent-instructions.ts";
import { agentSchema } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";

test("testing instructions favor reproduced user impact and concrete fixes", () => {
  const instructions = testingInstructions();
  assert.match(instructions, /user-facing/i);
  assert.match(instructions, /reproduce/i);
  assert.match(instructions, /concrete fix/i);
  assert.match(instructions, /speculative/i);
  assert.match(instructions, /complete coverage/i);
  assert(instructions.length < 3000);
});

test("optional user instructions extend the shared testing policy", () => {
  const instructions = testingInstructions("Focus on checkout.");
  assert(instructions.startsWith(testingInstructions()));
  assert.match(instructions, /Focus on checkout\./);
  const agent = agentSchema.parse({
    projectId: "project",
    systemPrompt: "  Focus on checkout.  ",
  });
  assert.equal(agent.systemPrompt, "Focus on checkout.");
  assert.throws(() =>
    agentSchema.parse({
      projectId: "project",
      systemPrompt: "x".repeat(12001),
    }),
  );
});

test("hosted SDK session receives the shared prompt and private login environment", async (t) => {
  let body:
    | {
        agent: {
          instructions: string;
          multi_agent: { enabled: boolean };
          tools: { type: string }[];
          text: { format: { type: string } };
        };
        environment: {
          env: { LUX_TEST_PASSWORD: string; APP_TOKEN: string };
          desktop: { enabled: boolean };
          container_size: string;
        };
        input: string;
      }
    | undefined;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.openai.com/v1/agents/sessions");
      body = await request.json();
      return Response.json({ id: "session-test", status: "running" });
    },
  );
  await new AgentsAPI("sk-test-never-real").createVanilla(
    "Test checkout.",
    "run-test",
    "attempt-test",
    { username: "tester", password: "private-password" },
    undefined,
    "Focus on checkout.",
    {
      credentials: {
        APP_TOKEN: "private-app-token",
        MCP_TOKEN: "private-mcp-token",
      },
      mcps: [
        {
          name: "support",
          url: "https://support.example.com/mcp",
          credentialEnv: "MCP_TOKEN",
          tools: ["read", "delete"],
          readOnlyTools: ["read"],
        },
      ],
      mcpTools: ["support/read"],
      browser: {
        origin: "https://lux.test",
        runId: "run-test",
        token: "private-browser-token",
      },
    },
  );
  assert.match(body!.agent.instructions, /Focus on checkout\./);
  assert.match(body!.agent.instructions, /concrete fix/i);
  assert.equal(body!.agent.multi_agent.enabled, false);
  assert.equal(body!.agent.tools[0]!.type, "mcp");
  assert.equal((body!.agent.tools[0] as { required?: boolean }).required, true);
  assert.deepEqual(body!.agent.tools[1], {
    type: "mcp",
    server_label: "support",
    allowed_tools: ["read"],
    transport: {
      type: "http",
      server_url: "https://support.example.com/mcp",
      authorization: "Bearer private-mcp-token",
    },
  });
  assert.equal(body!.environment.env.APP_TOKEN, "private-app-token");
  assert(!body!.agent.instructions.includes("private-app-token"));
  assert.equal(body!.agent.text.format.type, "json_schema");
  assert.equal(body!.environment.desktop.enabled, false);
  assert.equal(body!.environment.container_size, "small");
  assert.equal(body!.environment.env.LUX_TEST_PASSWORD, "private-password");
  assert(!body!.agent.instructions.includes("private-password"));
  assert(!body!.input.includes("private-password"));
});
