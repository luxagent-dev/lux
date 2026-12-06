// Manual paid evaluation: three sequential disposable sessions, six minutes
// total, an approved allowance, and a journal written before every create.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { APIError } from "openai";
import * as z from "zod";
import { AgentsAPI } from "../src/provider.ts";
import { MODEL } from "../src/domain.ts";
import { modelEstimate } from "../src/costs.ts";
import { testingInstructions } from "../src/agent-instructions.ts";
import { autonomousReportSchema } from "../src/autonomous-findings.ts";
import { nativeCheckReportSchema } from "../src/native-execution.ts";
import { cliEvaluationFiles } from "../test/cli-evaluation-fixture.ts";

const allowance = Number(
  process.argv
    .find((arg) => arg.startsWith("--allowance-cents="))
    ?.split("=")[1],
);
assert(
  Number.isInteger(allowance) && allowance >= 50 && allowance <= 100,
  "Approve 50–100 cents for the three-session evaluation.",
);
assert(process.env.OPENAI_API_KEY);
const cleanupOnly = process.argv.includes("--cleanup"),
  filename = "test-results/cli-evaluation.json";
const previous = await readFile(filename, "utf8").then(JSON.parse, (error) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});
assert(
  !previous || previous.cleanupComplete || cleanupOnly,
  "Recover the previous evaluation before another paid run.",
);
assert(!cleanupOnly || previous);
const receipt: Record<string, any> = cleanupOnly
  ? previous
  : {
      allowanceCents: allowance,
      passed: false,
      cleanupComplete: false,
      cases: [],
    };
const api = new AgentsAPI(process.env.OPENAI_API_KEY, 10000);
await mkdir("test-results", { recursive: true });
const save = () => writeFile(filename, JSON.stringify(receipt, null, 2));
const estimated = () =>
  receipt.cases.reduce(
    (sum: number, item: any) =>
      sum +
      (item.modelEstimatedMicros || 0) +
      (item.sessionCreating || item.sessionId ? 100000 : 0),
    0,
  );
await save();
const task =
  "Test only the supplied count-customers CLI with the supplied CSV. The CSV contains a header and two customers, Alice and Bob; the CLI must print 2. Run node /workspace/inputs/count-customers.cjs /workspace/inputs/customers.csv directly so its output is recorded. Inspect the source as needed. Do not modify the CLI or input. Report at most one actionable bug, using command://node/count-customers as its surface. This is a CLI-only test; no browser or network target is involved. Return the supplied JSON report.";
try {
  if (!cleanupOnly) {
    const deadline = Date.now() + 360000;
    for (const name of ["broken", "fresh_reproduction", "corrected"]) {
      assert(
        estimated() + 150000 < allowance * 10000,
        "Remaining evaluation allowance is too small for another session.",
      );
      const current: Record<string, any> = {
        name,
        attempt: randomUUID(),
        startedAt: Date.now(),
        sessionCreating: true,
        sessionRemoved: false,
      };
      receipt.cases.push(current);
      await save();
      try {
        const files = await cliEvaluationFiles(name === "corrected");
        current.inputs = files.map((file) => ({
          path: file.path,
          bytes: file.bytes.length,
          sha256: createHash("sha256").update(file.bytes).digest("hex"),
        }));
        const saved = receipt.cases[0]?.report?.findings?.[0];
        const schema =
          name === "fresh_reproduction"
            ? nativeCheckReportSchema.safeExtend({
                expected: z.literal(saved.expected),
              })
            : autonomousReportSchema;
        const input =
          name === "fresh_reproduction"
            ? `Independently check this saved CLI bug in this fresh workspace: ${JSON.stringify(saved)}. Run the saved command against the supplied files; do not reuse earlier observations or modify the files. Copy expected exactly from ${JSON.stringify(saved.expected)}. Return the supplied check schema; access failure is inconclusive.`
            : task;
        const session = await api.client.beta.agents.sessions
          .create({
            agent: {
              model: MODEL,
              instructions: testingInstructions(),
              multi_agent: { enabled: false },
              tools: [],
              text: {
                format: { type: "json_schema", schema: z.toJSONSchema(schema) },
              },
            },
            environment: {
              type: "openai_hosted",
              container_size: "small",
              network: { access: "disabled" },
              files: files.map((file) => ({
                type: "inline",
                path: file.path,
                data: file.bytes.toString("base64"),
              })),
            },
            input,
            metadata: { lux_attempt: current.attempt },
          })
          .catch((error) => {
            if (
              error instanceof APIError &&
              error.status &&
              error.status >= 400 &&
              error.status < 500 &&
              error.status !== 408
            )
              current.sessionCreating = false;
            throw error;
          });
        current.sessionId = session.id;
        await save();
        const until = Math.min(deadline, Date.now() + 120000);
        let turn;
        for (;;) {
          assert(
            Date.now() < until,
            "CLI evaluation session exceeded two minutes.",
          );
          const state = await api.retrieve(session.id, false);
          turn = await api.latestTurn(session.id);
          current.modelEstimatedMicros = Math.max(
            current.modelEstimatedMicros || 0,
            modelEstimate(turn?.usage || state.usage)?.micros || 0,
          );
          assert(
            estimated() < allowance * 10000,
            "Evaluation allowance reached.",
          );
          assert(
            state.status !== "failed" && turn?.status !== "failed",
            "CLI evaluation session failed.",
          );
          if (state.status === "idle" && turn?.status === "completed") break;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        current.turnId = turn.id;
        const answer = await api.finalAnswer(session.id, turn.id);
        current.report = schema.parse(JSON.parse(answer));
        assert.equal(current.report.blockers.length, 0);
        if (name === "broken") {
          assert.equal(current.report.findings.length, 1);
          const finding = current.report.findings[0];
          assert.equal(finding.surface, "command://node/count-customers");
          assert.match(finding.expected, /\b2\b/);
          assert.match(finding.actual, /\b1\b/);
          assert.match(finding.steps, /count-customers/);
        } else if (name === "fresh_reproduction") {
          assert.equal(current.report.status, "still_failing");
          assert.match(current.report.actual, /\b1\b/);
        } else assert.equal(current.report.findings.length, 0);
        const page = await api.client.beta.agents.sessions.items.list(
          session.id,
          { limit: 100, order: "asc" },
        );
        assert(
          !page.hasNextPage(),
          "CLI evaluation exceeded the bounded trace inventory.",
        );
        current.commands = page.data.flatMap((item) =>
          item.type === "command_execution" && item.turn_id === turn.id
            ? [
                {
                  command: item.command,
                  exitCode: item.exit_code,
                  output: item.output?.slice(0, 8000),
                  status: item.status,
                },
              ]
            : [],
        );
        const expectedOutput = name === "corrected" ? "2" : "1";
        assert(
          current.commands.some(
            (command: any) =>
              command.command.includes("count-customers") &&
              command.exitCode === 0 &&
              command.output
                ?.split(/\r?\n/)
                .some((line: string) => line.trim() === expectedOutput),
          ),
          "The provider trace must record the real CLI command and count.",
        );
        current.passed = true;
      } catch (error) {
        current.error = String(error).replaceAll(
          process.env.OPENAI_API_KEY!,
          "[redacted]",
        );
        throw error;
      } finally {
        await cleanupCase(current);
      }
    }
    assert.equal(
      new Set(receipt.cases.map((item: any) => item.sessionId)).size,
      3,
    );
    assert.deepEqual(receipt.cases[0].inputs, receipt.cases[1].inputs);
    receipt.passed = true;
  }
} finally {
  for (const item of receipt.cases)
    if (!item.cleanupComplete) await cleanupCase(item);
  receipt.cleanupComplete = receipt.cases.every(
    (item: any) => item.cleanupComplete,
  );
  receipt.estimatedMicros = estimated();
  await save();
}
async function cleanupCase(item: Record<string, any>) {
  try {
    if (item.sessionCreating && !item.sessionId) {
      const found = await api.findAttempt(item.attempt, item.startedAt);
      assert(
        found,
        "Session creation remains uncertain; recover before another paid run.",
      );
      item.sessionId = found.id;
      await save();
    }
    if (item.sessionId && !item.sessionRemoved) {
      try {
        const state = await api.retrieve(item.sessionId, false);
        item.modelEstimatedMicros = Math.max(
          item.modelEstimatedMicros || 0,
          modelEstimate(state.usage)?.micros || 0,
        );
        await api.closeSession(item.sessionId);
        await assert.rejects(
          () => api.retrieve(item.sessionId, false),
          (error) => error instanceof APIError && error.status === 404,
        );
        item.sessionRemoved = true;
      } catch (error) {
        if (error instanceof APIError && error.status === 404)
          item.sessionRemoved = true;
        else throw error;
      }
    }
    item.cleanupComplete =
      !item.sessionCreating || Boolean(item.sessionRemoved);
  } finally {
    receipt.estimatedMicros = estimated();
    await save();
  }
  assert(item.cleanupComplete, "Session cleanup remains pending.");
}
console.log(JSON.stringify(receipt));
