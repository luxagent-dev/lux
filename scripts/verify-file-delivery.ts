import { cliRuntime } from "../src/cli-runtime.ts";
import { CLI_IDS, CLI_RELEASES } from "../src/cli-catalog.ts";
// Manual qualification only: one disposable session, three minutes, an approved
// allowance, and independently downloaded bytes. Never run in ordinary tests.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { APIError } from "openai";
import * as z from "zod";
import { AgentsAPI } from "../src/provider.ts";
import { MODEL } from "../src/domain.ts";
import { modelEstimate } from "../src/costs.ts";
import { autonomousReportSchema } from "../src/autonomous-findings.ts";

const allowance = Number(
  process.argv
    .find((arg) => arg.startsWith("--allowance-cents="))
    ?.split("=")[1],
);
assert(Number.isInteger(allowance) && allowance >= 25 && allowance <= 100);
assert(
  process.env.OPENAI_API_KEY,
  "Configure the dedicated qualification key.",
);
const qualifyClis = process.argv.includes("--clis");
const cleanupOnly = process.argv.includes("--cleanup");
const filename = "test-results/file-provider.json";
const previous = await readFile(filename, "utf8").then(JSON.parse, (error) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});
assert(
  !previous || previous.cleanupComplete || cleanupOnly,
  "Finish the previous session cleanup first.",
);
assert(!cleanupOnly || previous);
const receipt: Record<string, any> = cleanupOnly
  ? previous
  : {
      attempt: randomUUID(),
      startedAt: Date.now(),
      allowanceCents: allowance,
      passed: false,
      cleanupComplete: false,
    };
await mkdir("test-results", { recursive: true });
const save = () => writeFile(filename, JSON.stringify(receipt, null, 2));
const api = new AgentsAPI(process.env.OPENAI_API_KEY, 10000);
const inputs = qualifyClis
  ? []
  : [
      { name: "customers.csv", bytes: Buffer.from("name\nAlice\nBob\n") },
      {
        name: "binary.bin",
        bytes: Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      },
    ];
const hash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
await save();
try {
  if (!cleanupOnly) {
    receipt.sessionCreating = true;
    await save();
    const runtime = cliRuntime(qualifyClis ? [...CLI_IDS] : []);
    const session = await api.client.beta.agents.sessions
      .create({
        agent: {
          model: MODEL,
          instructions: qualifyClis
            ? "Run node /workspace/check-clis.cjs once. It independently checks installed CLI versions and copies the setup receipt into this turn outputs. Setup failure is a blocker. Return the supplied JSON schema with no findings when setup succeeds."
            : "Run node /workspace/copy.cjs once. It copies the two input files to /workspace/outputs/files/. Finish with the supplied JSON schema: findings and blockers only. No Markdown, download links, or extra report fields. Do not report a bug when the copy succeeds.",
          tools: [],
          multi_agent: { enabled: false },
          text: {
            format: {
              type: "json_schema",
              schema: z.toJSONSchema(autonomousReportSchema),
            },
          },
        },
        environment: {
          type: "openai_hosted",
          container_size: "small",
          network: { access: qualifyClis ? "enabled" : "disabled" },
          setup_commands: runtime.setup_commands,
          files: [
            ...runtime.files,
            ...(qualifyClis
              ? [
                  {
                    type: "inline" as const,
                    path: "/workspace/check-clis.cjs",
                    data: Buffer.from(
                      "const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');const setup=JSON.parse(fs.readFileSync('/workspace/outputs/cli-setup.json','utf8'));assert(setup.ready);for(const tool of setup.tools){const version=cp.execFileSync(tool.path,['--version'],{encoding:'utf8',timeout:5000});assert(version.includes(tool.id.split('@')[1]));}fs.mkdirSync('/workspace/outputs/files',{recursive:true});fs.writeFileSync('/workspace/outputs/files/cli-setup.json',JSON.stringify(setup));",
                    ).toString("base64"),
                  },
                ]
              : []),
            ...inputs.map(({ name, bytes }) => ({
              type: "inline" as const,
              path: `/workspace/inputs/${name}`,
              data: bytes.toString("base64"),
            })),
            {
              type: "inline",
              path: "/workspace/copy.cjs",
              data: Buffer.from(
                "const fs=require('node:fs');fs.mkdirSync('/workspace/outputs/files',{recursive:true});for(const name of ['customers.csv','binary.bin'])fs.copyFileSync('/workspace/inputs/'+name,'/workspace/outputs/files/'+name);",
              ).toString("base64"),
            },
          ],
        },
        input: qualifyClis
          ? "Check the installed CLI versions and finish."
          : "Copy both files with the supplied script and finish.",
        metadata: { lux_attempt: receipt.attempt },
      })
      .catch((error) => {
        if (
          error instanceof APIError &&
          error.status &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408
        )
          receipt.sessionCreating = false;
        throw error;
      });
    receipt.sessionId = session.id;
    await save();
    const deadline = Date.now() + 180000;
    let turn;
    for (;;) {
      assert(
        Date.now() < deadline,
        "File qualification exceeded three minutes.",
      );
      const current = await api.retrieve(session.id, false);
      turn = await api.latestTurn(session.id);
      const usage = modelEstimate(turn?.usage || current.usage);
      if (usage) receipt.modelEstimatedMicros = usage.micros;
      assert(
        (receipt.modelEstimatedMicros || 0) < (allowance - 10) * 10000,
        "Model allowance reached.",
      );
      assert(
        current.status !== "failed" && turn?.status !== "failed",
        "File qualification failed.",
      );
      if (current.status === "idle" && turn?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    receipt.turnId = turn.id;
    const publishedUntil = Date.now() + 20000;
    while (Date.now() < publishedUntil) {
      const inventory = await api.client.beta.agents.sessions.artifacts.list(
        session.id,
        { limit: 100 },
      );
      receipt.artifacts = inventory.data.map(
        ({ id, path, turn_id, size_bytes }) => ({
          id,
          path,
          turnId: turn_id,
          bytes: size_bytes,
        }),
      );
      if (
        (qualifyClis
          ? ["/workspace/outputs/files/cli-setup.json"]
          : inputs.map((file) => `/workspace/outputs/files/${file.name}`)
        ).every((path) =>
          inventory.data.some(
            (artifact) =>
              artifact.turn_id === turn.id && artifact.path === path,
          ),
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const answer = await api.finalAnswer(session.id, turn.id);
    const report = autonomousReportSchema.parse(JSON.parse(answer));
    assert.equal(report.blockers.length, 0);
    assert.equal(report.findings.length, 0);
    receipt.strictJsonReport = true;
    receipt.files = [];
    for (const file of inputs) {
      const path = `/workspace/outputs/files/${file.name}`;
      const bytes = await api.artifactFile(session.id, turn.id, path, 1048576);
      assert.deepEqual(bytes, file.bytes);
      receipt.files.push({ path, bytes: bytes.length, sha256: hash(bytes) });
    }
    if (qualifyClis) {
      const bytes = await api.artifactFile(
        session.id,
        turn.id,
        "/workspace/outputs/files/cli-setup.json",
        16384,
      );
      const setup = JSON.parse(bytes.toString());
      assert.equal(setup.ready, true);
      assert.deepEqual(
        setup.tools.map((tool: any) => tool.id),
        [...CLI_IDS],
      );
      for (const tool of setup.tools) {
        const release =
          CLI_RELEASES[tool.id.split("@")[0] as keyof typeof CLI_RELEASES];
        assert(tool.version.includes(release.version));
        assert(
          Object.values(release.assets).some(
            (asset) => asset.sha256 === tool.sha256,
          ),
        );
      }
      receipt.cliSetup = setup;
    }
    receipt.passed = true;
  }
} finally {
  await cleanup();
}
async function cleanup() {
  if (receipt.sessionCreating && !receipt.sessionId) {
    const found = await api.findAttempt(receipt.attempt, receipt.startedAt);
    if (found) {
      receipt.sessionId = found.id;
      await save();
    }
  }
  if (receipt.sessionId && !receipt.sessionRemoved) {
    try {
      const current = await api.retrieve(receipt.sessionId, false);
      const usage = modelEstimate(current.usage);
      if (usage)
        receipt.modelEstimatedMicros = Math.max(
          receipt.modelEstimatedMicros || 0,
          usage.micros,
        );
      await api.cancel(receipt.sessionId);
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          await api.delete(receipt.sessionId);
          break;
        } catch (error) {
          if (!(error instanceof APIError) || error.status !== 409) throw error;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
      await assert.rejects(
        () => api.retrieve(receipt.sessionId, false),
        (error) => error instanceof APIError && error.status === 404,
      );
      receipt.sessionRemoved = true;
    } catch (error) {
      if (error instanceof APIError && error.status === 404)
        receipt.sessionRemoved = true;
      else receipt.cleanupPending = true;
    }
  }
  receipt.cleanupComplete =
    !receipt.sessionCreating || !!receipt.sessionRemoved;
  await save();
  assert(
    receipt.cleanupComplete,
    "Session cleanup is pending; recover the saved attempt before another paid run.",
  );
}

console.log(JSON.stringify(receipt));
