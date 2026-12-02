// Failures: empty/skipped inventories download evidence; lazy loading loses
// recording references or image links; shared evidence downloads repeatedly;
// skipping output suppresses repair validation or records a failed pass as saved.
import test from "node:test";
import assert from "node:assert/strict";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import type { Run, Evidence, Finding } from "../src/domain.ts";
import type { AgentsAPI } from "../src/provider.ts";

test("native artifact retention reads linked bodies only when needed", async () => {
  for (const scenario of [
    "empty",
    "unsupported",
    "saved",
    "oversized",
    "image",
    "recording",
  ] as const) {
    const path = `/workspace/outputs/proof.${scenario === "recording" ? "mp4" : "png"}`;
    const findings = ["first", "second"].map((id) => ({
      id,
      evidenceIds: ["source"],
    })) as Finding[];
    const reads: string[] = [];
    const source = { id: "source", observation: { body: path } } as Evidence;
    const summaries =
      scenario === "saved"
        ? [{ id: "retained", observation: { artifactId: "artifact" } }]
        : [];
    let saved = false;
    const store = {
      async forRun(kind: string) {
        return kind === "finding" ? findings : summaries;
      },
      async get(kind: string, id: string) {
        if (kind === "evidence") {
          reads.push(id);
          return source;
        }
        return findings.find((f) => f.id === id);
      },
      async insert(_kind: string, data: Evidence) {
        return { ...data, id: "retained" };
      },
      async update(kind: string, id: string, patch: Partial<Finding>) {
        if (kind === "run") saved = true;
        else
          Object.assign(
            findings.find((f) => f.id === id)!,
            patch,
          );
      },
    } as unknown as PostgresStore;
    const artifact = {
      id: "artifact",
      path: scenario === "unsupported" ? "/workspace/outputs/proof.zip" : path,
      session_id: "s",
      turn_id: "t",
      size_bytes: scenario === "oversized" ? 9_000_000 : 8,
    };
    const api = {
      async listArtifacts() {
        return { data: scenario === "empty" ? [] : [artifact] };
      },
      async artifactFile() {
        return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      },
    } as unknown as AgentsAPI;
    await retainNativeArtifacts(
      store,
      {
        id: "run",
        sessionId: "s",
        snapshot: { project: { origin: "https://example.test" } },
      } as Run,
      api,
      "t",
      [],
    );
    const retained = ["image", "recording"].includes(scenario);
    assert.equal(reads.length, retained ? 1 : 0, scenario);
    assert.equal(saved, true);
    for (const finding of findings)
      assert.equal(
        finding.evidenceIds.includes("retained"),
        retained,
        scenario,
      );
  }
});
