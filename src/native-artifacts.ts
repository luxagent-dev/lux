import { stageRepair } from "./repair-approval.ts";
import { createHmac } from "node:crypto";
import {
  LEGACY_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_BYTES,
  RUN_SCREENSHOT_BUDGET_BYTES,
} from "./screenshot-budget.ts";
import {
  artifactInventory,
  withArtifactInventory,
} from "./artifact-inventory.ts";
import { retainGeneratedFiles } from "./generated-files.ts";
import { MAX_RECORDING_BYTES } from "./finding-reproduction.ts";
import { repairPayloadSchema } from "./repair-plan.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Run } from "./domain.ts";
import { ensure, redact, secretVariants } from "./domain.ts";
import type { AgentsAPI } from "./provider.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { publishRepair, repairPublisher } from "./repair-github.ts";

// Files downloaded at the same time. Each is at most a few megabytes.
const DOWNLOADS = 5;

const outputs = "/workspace/outputs/";
// Lux chose these names and finds the files by them.
const FAILURE_FILE =
  /^\/workspace\/outputs\/(?:browser\/)?failure-(?:context\.json|screenshot\.png)$/;

// The path saved with a file. A saved login can be a common word, so a match
// hides only that part of the name; the file itself is always kept. The folder
// is fixed text and stays readable.
function storedPath(path: string, secrets: string[]) {
  if (FAILURE_FILE.test(path)) return path;
  const name = path.slice(outputs.length);
  let hidden = 0;
  for (const secret of secretVariants(secrets))
    for (let length = secret.length - 1; length > hidden; length--)
      if (
        name.startsWith(secret.slice(-length)) &&
        outputs.endsWith(secret.slice(0, -length))
      )
        hidden = length;
  return (
    outputs + redact((hidden ? "[redacted]" : "") + name.slice(hidden), secrets)
  );
}

// The ID saved with a file. A later pass recognizes the file by it.
function storedId(run: Run, id: string, secrets: string[]) {
  if (redact(id, secrets) === id) return id;
  const key = process.env.LUX_CSRF_SECRET;
  ensure(key, "LUX_CSRF_SECRET is required.", 503);
  return createHmac("sha256", key)
    .update(`agent-artifact:${run.id}:${id}`)
    .digest("hex");
}

// Copy bounded, immutable output before deleting the sandbox. Evidence remains
// private in Lux storage; provider artifact links are never the only copy.
export async function retainNativeArtifacts(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
  turnId: string,
  secrets: string[],
  publish = true,
) {
  // Files from this sandbox can hold a private repository's code.
  if (run.investigation?.private) return;
  if (run.nativeArtifactsSaved === turnId) return;
  await withArtifactInventory(api, run.sessionId!, turnId, () =>
    retainArtifactPass(store, run, api, turnId, secrets, publish),
  );
}

async function retainArtifactPass(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
  turnId: string,
  secrets: string[],
  publish: boolean,
) {
  const page = await artifactInventory(api, run.sessionId!, turnId);
  const artifacts = page.data.filter(
    (a) =>
      a.session_id === run.sessionId &&
      a.turn_id === turnId &&
      a.path.startsWith(outputs),
  );
  await retainGeneratedFiles(store, run, api, turnId, artifacts, secrets);
  const saved = await store.forRun("evidence", run.id, false, {
    trace: false,
  });
  const findings = await store.forRun("finding", run.id);
  // Evidence is immutable. Reuse only its body within this pass, without
  // retaining screenshots or recordings in the cache.
  const evidenceBodies = new Map<string, string>();
  const recordingPaths = new Set<string>();
  let bodiesLoaded = false;
  // Earlier versions saved the service's own ID.
  const alreadySaved = ({ id }: { id: string }) => {
    const ids: unknown[] = [id, storedId(run, id, secrets)];
    return saved.some((item) => ids.includes(item.observation.artifactId));
  };
  // Saved text hides credentials, so a file named after one appears there as
  // its hidden name. A hidden name shared by several files identifies none.
  const shownPaths = [...new Set(artifacts.map((a) => a.path))].map((path) =>
    redact(path, secrets),
  );
  const mentions = (body: string | undefined, path: string) => {
    const shown = redact(path, secrets);
    return (
      !!body?.includes(shown) &&
      shownPaths.filter((other) => other === shown).length === 1
    );
  };
  const recordingMentioned = (path: string) =>
    recordingPaths.has(path) ||
    (redact(path, secrets) !== path &&
      [...evidenceBodies.values()].some((body) => mentions(body, path)));
  // Unread -> loaded when a possible recording or a retained output needs
  // finding links. Repeated output links reuse this pass's immutable bodies.
  const loadBodies = async () => {
    if (bodiesLoaded) return;
    const summaries = new Map(saved.map((item) => [item.id, item]));
    const linked = [...new Set(findings.flatMap((f) => f.evidenceIds))];
    // Each step can hold a screenshot, so load a few at a time.
    for (let offset = 0; offset < linked.length; offset += 8) {
      const bodies = await Promise.all(
        linked.slice(offset, offset + 8).map(async (id) => {
          const summary = summaries.get(id);
          const source = summary
            ? await store.hydrate(summary)
            : await store.get("evidence", id);
          return [id, String(source.observation.body || "")] as const;
        }),
      );
      for (const [id, body] of bodies) {
        evidenceBodies.set(id, body);
        for (const path of body.match(
          /\/workspace\/outputs\/[A-Za-z0-9_./-]+\.(?:mp4|webm)/gi,
        ) || [])
          recordingPaths.add(path);
      }
    }
    bodiesLoaded = true;
  };
  let artifactBytes = saved.reduce(
    (sum, item) =>
      sum +
      (item.observation.hasScreenshot || item.observation.screenshot
        ? (item.observation.screenshotBytes ?? LEGACY_SCREENSHOT_BYTES)
        : 0),
    0,
  );
  let recordings = saved.filter(
    (item) => item.observation.hasRecording || item.observation.recording,
  ).length;
  if (
    recordings < 2 &&
    artifacts.some(
      (artifact) =>
        /\.(mp4|webm)$/i.test(artifact.path) &&
        artifact.size_bytes <= MAX_RECORDING_BYTES &&
        !artifact.path.startsWith("/workspace/outputs/files/") &&
        !alreadySaved(artifact),
    )
  )
    await loadBodies();
  // Files left out, so a missing one can be explained.
  const skipped = { tooLarge: 0, overRunLimit: 0, extraRecordings: 0 };
  const wanted: { artifact: (typeof artifacts)[number]; maxBytes: number }[] =
    [];
  for (const artifact of artifacts
    .filter(
      (a) =>
        (/\.(txt|json|png|jpe?g)$/i.test(a.path) ||
          (/\.(mp4|webm)$/i.test(a.path) && recordingMentioned(a.path))) &&
        !a.path.endsWith("/repair.json") &&
        !a.path.startsWith("/workspace/outputs/files/"),
    )
    .sort(
      (a, b) =>
        Number(/\/failure-(context\.json|screenshot\.png)$/.test(b.path)) -
        Number(/\/failure-(context\.json|screenshot\.png)$/.test(a.path)),
    )) {
    if (alreadySaved(artifact)) continue;
    const recording = /\.(mp4|webm)$/i.test(artifact.path);
    if (recording && recordings++ >= 2) {
      skipped.extraRecordings++;
      continue;
    }
    const maxBytes = recording ? MAX_RECORDING_BYTES : MAX_SCREENSHOT_BYTES;
    if (artifact.size_bytes > maxBytes) {
      skipped.tooLarge++;
      continue;
    }
    // Agent outputs share the run's screenshot budget, so a run that writes
    // many files can't store unbounded evidence.
    if (artifactBytes + artifact.size_bytes > RUN_SCREENSHOT_BUDGET_BYTES) {
      skipped.overRunLimit++;
      continue;
    }
    artifactBytes += artifact.size_bytes;
    wanted.push({ artifact, maxBytes });
  }
  if (page.has_more || Object.values(skipped).some(Boolean))
    withLogContext({ owner: store.owner, runId: run.id }, () =>
      log.warn("Some files the agent saved were not kept", {
        ...skipped,
        saving: wanted.length,
        moreThanLuxLists: page.has_more,
      }),
    );
  if (wanted.length) await loadBodies();
  const evidenceFor = (
    artifact: (typeof artifacts)[number],
    bytes: Buffer,
  ): Parameters<PostgresStore["withUploads"]>[0][number] => {
    const recording = /\.(mp4|webm)$/i.test(artifact.path);
    const png = artifact.path.endsWith(".png");
    const jpeg = /\.jpe?g$/i.test(artifact.path);
    if (png)
      ensure(
        bytes
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        "Invalid screenshot artifact.",
        502,
      );
    if (jpeg)
      ensure(
        bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
        "Invalid screenshot artifact.",
        502,
      );
    return {
      runId: run.id,
      phase: run.phase,
      kind: "agent_artifact",
      contextId: run.sessionId!,
      action: {
        action: "Saved agent output",
        path: storedPath(artifact.path, secrets),
      },
      observation: {
        artifactId: storedId(run, artifact.id, secrets),
        url: run.snapshot.project.origin,
        ...(recording
          ? {
              recording: {
                mediaType: artifact.path.toLowerCase().endsWith(".mp4")
                  ? ("video/mp4" as const)
                  : ("video/webm" as const),
                data: bytes.toString("base64"),
              },
            }
          : png || jpeg
            ? {
                screenshot: {
                  mediaType: jpeg ? "image/jpeg" : "image/png",
                  data: bytes.toString("base64"),
                },
              }
            : { body: redact(bytes.toString("utf8"), secrets) }),
      },
    };
  };
  const link = async (
    artifact: (typeof artifacts)[number],
    retained: { id: string },
  ) => {
    for (const finding of findings) {
      if (
        finding.evidenceIds.some((id) =>
          mentions(evidenceBodies.get(id), artifact.path),
        )
      ) {
        const current = await store.get("finding", finding.id);
        if (!current.evidenceIds.includes(retained.id))
          await store.update("finding", finding.id, {
            evidenceIds: [...current.evidenceIds, retained.id],
          });
      }
    }
  };
  // Download a few files together, store them together, then save their records
  // in order. A failed download stops the pass there, so a retry continues after
  // the files already saved.
  for (let start = 0; start < wanted.length; start += DOWNLOADS) {
    const batch = wanted.slice(start, start + DOWNLOADS);
    const files = await Promise.allSettled(
      batch.map(({ artifact, maxBytes }) =>
        api.artifactFile(run.sessionId!, turnId, artifact.path, maxBytes),
      ),
    );
    const ready: ReturnType<typeof evidenceFor>[] = [];
    let failure: { reason: unknown } | undefined;
    for (const [index, file] of files.entries())
      try {
        if (file.status === "rejected") throw file.reason;
        ready.push(evidenceFor(batch[index]!.artifact, file.value));
      } catch (reason) {
        failure = { reason };
        break;
      }
    await store.withUploads(ready, async (uploads) => {
      for (const [index, evidence] of ready.entries())
        await link(
          batch[index]!.artifact,
          await store.insert("evidence", evidence, uploads[index]),
        );
    });
    if (failure) throw failure.reason;
  }
  if (publish && run.repair && !run.repairResult) {
    const artifact = artifacts.find(
      (a) => a.path === "/workspace/outputs/repair.json",
    );
    ensure(
      artifact,
      "The agent did not produce a validated repair artifact.",
      409,
    );
    if (artifact) {
      // Existing publication validation owns paths, baselines, checks, media,
      // repository/commit identity and uncertain-publication protection.
      const payload = await api.artifactFile(
        run.sessionId!,
        turnId,
        artifact.path,
        3_500_000,
      );
      const raw = repairPayloadSchema.parse(
        JSON.parse(payload.toString("utf8")),
      );
      const content =
        JSON.stringify(raw) +
        [...raw.files, raw.media.before, raw.media.after]
          .map((file) => Buffer.from(file.content, "base64").toString("utf8"))
          .join("\n");
      ensure(
        !secrets.filter(Boolean).some((secret) => content.includes(secret)),
        "Repair output contains a credential.",
        409,
      );
      for (const [index, check] of raw.checks.entries()) {
        if (
          saved.some(
            (item) =>
              item.observation.nativeRepairArtifactId === artifact.id &&
              item.observation.nativeRepairCheckIndex === index,
          )
        )
          continue;
        await store.insert("evidence", {
          runId: run.id,
          phase: "verify",
          kind: "repair_check",
          contextId: run.sessionId!,
          action: { action: "Native repair check", name: check.name },
          observation: {
            body: check.output,
            status: check.code,
            nativeRepairArtifactId: artifact.id,
            nativeRepairCheckIndex: index,
          },
        });
      }
      if (run.repair.fork) await stageRepair(store, run, raw);
      else {
        const github = await repairPublisher(store, run);
        await publishRepair(store, run, raw, github);
      }
    }
  }
  await store.update("run", run.id, { nativeArtifactsSaved: turnId });
}
