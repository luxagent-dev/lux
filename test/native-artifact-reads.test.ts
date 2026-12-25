// Failures: empty/skipped inventories download evidence; lazy loading loses
// recording references or image links; shared evidence downloads repeatedly;
// skipping output suppresses repair validation or records a failed pass as saved;
// a login that is a common word loses evidence, or stays readable in a file name.
import test from "node:test";
import assert from "node:assert/strict";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { redact } from "../src/domain.ts";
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

test("files named after a saved login are kept with that part of the name hidden", async () => {
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  // Each saved login, then each file with the name Lux stores for it.
  const cases: [string[], Record<string, string>][] = [
    [
      ["admin", "outputs"],
      {
        "admin-settings-error.png": "[redacted]-settings-error.png",
        "admin/orders.txt": "[redacted]/orders.txt",
        "checkout.png": "checkout.png",
        "admin-login.mp4": "[redacted]-login.mp4",
      },
    ],
    [["demo", "png"], { "demo-page.png": "[redacted]-page.[redacted]" }],
    // Lux looks its own failure files up by name.
    [
      ["failure", "context"],
      {
        "failure-context.json": "failure-context.json",
        "failure-screenshot.png": "failure-screenshot.png",
        "failure-list.txt": "[redacted]-list.txt",
      },
    ],
    [
      ["fixture&value"],
      {
        "proof-fixture&value.png": "proof-[redacted].png",
        "fixture&value/proof.txt": "[redacted]/proof.txt",
        "proof-fixture%26value.png": "proof-[redacted].png",
      },
    ],
  ];
  for (const [secrets, files] of cases) {
    const names = Object.keys(files);
    // A finding's saved text already has its credentials hidden.
    const body = redact(
      names.map((name) => `/workspace/outputs/${name}`).join("\n"),
      secrets,
    );
    const finding = { id: "finding", evidenceIds: ["source"] } as Finding;
    const retained: Evidence[] = [];
    const downloads: string[] = [];
    await retainNativeArtifacts(
      {
        forRun: async (kind: string) => (kind === "finding" ? [finding] : []),
        get: async (kind: string) =>
          kind === "finding" ? finding : { observation: { body } },
        insert: async (_kind: string, data: Evidence) => {
          const id = `retained-${retained.push(data)}`;
          return { ...data, id };
        },
        update: async (kind: string, _id: string, patch: Partial<Finding>) => {
          if (kind === "finding") Object.assign(finding, patch);
        },
      } as unknown as PostgresStore,
      {
        id: "run",
        sessionId: "s",
        snapshot: { project: { origin: "https://example.test" } },
      } as Run,
      {
        listArtifacts: async () => ({
          data: names.map((name) => ({
            id: name,
            path: `/workspace/outputs/${name}`,
            session_id: "s",
            turn_id: "t",
            size_bytes: 8,
          })),
        }),
        artifactFile: async (_session: string, _turn: string, path: string) => {
          downloads.push(path);
          return path.endsWith(".png")
            ? image
            : Buffer.from(`Signed in as ${secrets[0]}`);
        },
      } as unknown as AgentsAPI,
      "t",
      secrets,
    );
    assert.deepEqual(
      Object.fromEntries(
        retained.map(({ observation, action }) => [
          observation.artifactId,
          action.path,
        ]),
      ),
      Object.fromEntries(
        Object.entries(files).map(([name, stored]) => [
          name,
          `/workspace/outputs/${stored}`,
        ]),
      ),
    );
    // The original name still downloads the file, and the finding links it.
    assert.deepEqual(
      downloads.sort(),
      names.map((name) => `/workspace/outputs/${name}`).sort(),
    );
    assert.equal(finding.evidenceIds.length, names.length + 1);
    for (const { observation } of retained)
      if (observation.body)
        assert.equal(observation.body, "Signed in as [redacted]");
  }
});
