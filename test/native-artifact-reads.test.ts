// Failures: empty/skipped inventories download evidence; lazy loading loses
// recording references or image links; shared evidence downloads repeatedly;
// skipping output suppresses repair validation or records a failed pass as saved;
// a login that is a common word loses evidence, or stays readable in a file name;
// a finding links files it does not mention; linked steps are looked up again,
// or read one at a time, or all at once.
import test from "node:test";
import assert from "node:assert/strict";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { redact } from "../src/domain.ts";
import type { Run, Evidence, Finding } from "../src/domain.ts";
import type { AgentsAPI } from "../src/provider.ts";

process.env.LUX_CSRF_SECRET ??= "native-artifact-reads-fixture";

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
      withUploads: (_evidence: Evidence[], work: (uploads: []) => unknown) =>
        work([]),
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

// Runs one pass over the files, with one finding that mentions some of them.
async function keepFiles(
  secrets: string[],
  names: string[],
  options: {
    mentioned?: string[];
    saved?: Pick<Evidence, "observation">[];
  } = {},
) {
  // A finding's saved text already has its credentials hidden.
  const body = redact(
    (options.mentioned ?? names)
      .map((name) => `/workspace/outputs/${name}`)
      .join("\n"),
    secrets,
  );
  const finding = { id: "finding", evidenceIds: ["source"] } as Finding;
  const retained: Evidence[] = [];
  const downloads: string[] = [];
  await retainNativeArtifacts(
    {
      forRun: async (kind: string) =>
        kind === "finding" ? [finding] : (options.saved ?? []),
      get: async (kind: string) =>
        kind === "finding" ? finding : { observation: { body } },
      withUploads: (_evidence: Evidence[], work: (uploads: []) => unknown) =>
        work([]),
      insert: async (_kind: string, data: Evidence) => {
        const item = { ...data, id: `retained-${retained.length + 1}` };
        retained.push(item);
        return item;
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
          id: `/workspace/outputs/${name}`,
          path: `/workspace/outputs/${name}`,
          session_id: "s",
          turn_id: "t",
          size_bytes: 8,
        })),
      }),
      artifactFile: async (_session: string, _turn: string, path: string) => {
        downloads.push(path.slice("/workspace/outputs/".length));
        return path.endsWith(".png")
          ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
          : Buffer.from(`Signed in as ${secrets[0]}`);
      },
    } as unknown as AgentsAPI,
    "t",
    secrets,
  );
  const linked = finding.evidenceIds
    .slice(1)
    .map((id) => downloads[retained.findIndex((item) => item.id === id)]);
  return { retained, downloads, linked };
}

test("files named after a saved login are kept with that part of the name hidden", async () => {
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
        "other-fixture%26value.png": "other-[redacted].png",
      },
    ],
    [["/slash+value=="], { "slash+value==.txt": "[redacted].txt" }],
    [["outputs/inside"], { "inside-page.png": "[redacted]-page.png" }],
  ];
  for (const [secrets, files] of cases) {
    const names = Object.keys(files);
    const { retained, downloads, linked } = await keepFiles(secrets, names);
    // The original name still downloads the file, and the finding links it.
    assert.deepEqual(downloads.toSorted(), names.toSorted());
    assert.deepEqual(linked, downloads);
    for (const [index, { action, observation }] of retained.entries()) {
      assert.equal(
        action.path,
        `/workspace/outputs/${files[downloads[index]!]}`,
      );
      if (observation.body)
        assert.equal(observation.body, "Signed in as [redacted]");
    }
  }
});

test("a later pass recognizes files that were already saved", async () => {
  const secrets = ["fixture-login"];
  const names = ["fixture-login.png", "checkout.png"];
  const { retained } = await keepFiles(secrets, names);
  assert.equal(retained.length, 2);
  assert.doesNotMatch(JSON.stringify(retained), /fixture-login/);
  assert.equal(
    retained[1]!.observation.artifactId,
    "/workspace/outputs/checkout.png",
  );
  const later = await keepFiles(secrets, names, { saved: retained });
  assert.deepEqual(later.downloads, []);
  // Files saved by an earlier version have the unchanged ID.
  const earlier = names.map((name) => ({
    observation: { artifactId: `/workspace/outputs/${name}` },
  }));
  const upgraded = await keepFiles(secrets, names, { saved: earlier });
  assert.deepEqual(upgraded.downloads, []);
});

test("a hidden name shared by several files links none of them", async () => {
  const secrets = ["alice", "carol", "bob"];
  const images = await keepFiles(
    secrets,
    ["alice.png", "bob.png", "[redacted].png", "bob-cart.png"],
    { mentioned: ["bob.png", "bob-cart.png"] },
  );
  assert.equal(images.retained.length, 4);
  assert.deepEqual(images.linked, ["bob-cart.png"]);
  const recordings = await keepFiles(
    secrets,
    ["alice.mp4", "carol.mp4", "bob.mp4", "bob-cart.mp4"],
    { mentioned: ["bob.mp4", "bob-cart.mp4"] },
  );
  assert.deepEqual(recordings.linked, ["bob-cart.mp4"]);
  assert.deepEqual(recordings.downloads, ["bob-cart.mp4"]);
});

test("linked steps are read a few at a time, without looking them up again", async () => {
  const steps = Array.from({ length: 40 }, (_, index) => `step-${index}`);
  const findings = [
    { id: "first", evidenceIds: steps.slice(0, 25) },
    { id: "second", evidenceIds: [...steps.slice(20), "earlier-run"] },
  ] as Finding[];
  const looked: string[] = [],
    read: string[] = [];
  let reading = 0,
    most = 0;
  const saved: string[] = [];
  await retainNativeArtifacts(
    {
      forRun: async (kind: string) =>
        kind === "finding"
          ? findings
          : steps.map((id) => ({ id, observation: { body: "summary" } })),
      get: async (kind: string, id: string) => {
        if (kind === "finding") return findings.find((f) => f.id === id);
        looked.push(id);
        return { id, observation: {} };
      },
      hydrate: async (item: Evidence) => {
        read.push(item.id);
        most = Math.max(most, ++reading);
        await new Promise((done) => setTimeout(done, 1));
        reading--;
        const body =
          item.id === "step-30" ? "/workspace/outputs/proof.png" : "";
        return { ...item, observation: { body } };
      },
      withUploads: (_evidence: Evidence[], work: (uploads: []) => unknown) =>
        work([]),
      insert: async (_kind: string, data: Evidence) => {
        saved.push(String(data.action.path));
        return { ...data, id: "retained" };
      },
      update: async (kind: string, id: string, patch: Partial<Finding>) => {
        if (kind === "finding")
          Object.assign(
            findings.find((f) => f.id === id)!,
            patch,
          );
      },
    } as unknown as PostgresStore,
    {
      id: "run",
      sessionId: "s",
      snapshot: { project: { origin: "https://example.test" } },
    } as Run,
    {
      listArtifacts: async () => ({
        data: [
          {
            id: "artifact",
            path: "/workspace/outputs/proof.png",
            session_id: "s",
            turn_id: "t",
            size_bytes: 8,
          },
        ],
      }),
      artifactFile: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    } as unknown as AgentsAPI,
    "t",
    [],
  );
  assert.deepEqual(saved, ["/workspace/outputs/proof.png"]);
  assert(!findings[0]!.evidenceIds.includes("retained"));
  assert(findings[1]!.evidenceIds.includes("retained"));
  assert.deepEqual(looked, ["earlier-run"]);
  assert.deepEqual(read.toSorted(), steps.toSorted());
  assert(most > 1 && most <= 8, `${most} steps read at once`);
});
