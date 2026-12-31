import { createHash } from "node:crypto";
import { ensure } from "./domain.ts";
import type { Evidence, Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import type { AgentsAPI } from "./provider.ts";
import { fileNameSchema, MAX_FILE_BYTES } from "./project-files.ts";

const directory = "/workspace/outputs/files/";
export function generatedFileMetadata(evidence: Evidence[]) {
  return evidence
    .filter((e) => e.kind === "generated_file" && e.observation.file)
    .map((e) => ({
      id: e.id,
      name: e.observation.file!.name,
      size: e.observation.file!.size,
      sha256: e.observation.file!.sha256,
    }));
}
const savedFiles = (store: PostgresStore, runId: string) =>
  store.forRun("evidence", runId, false, { evidence: "generated_file" });
export async function listGeneratedFiles(store: PostgresStore, runId: string) {
  return generatedFileMetadata(await savedFiles(store, runId));
}
export async function readGeneratedFile(store: PostgresStore, id: string) {
  const evidence = await store.get("evidence", id);
  const file = evidence.observation.file;
  ensure(
    evidence.kind === "generated_file" && typeof file?.data === "string",
    "File not found.",
    404,
  );
  const bytes = Buffer.from(file.data, "base64");
  ensure(
    bytes.length === file.size &&
      bytes.length <= MAX_FILE_BYTES &&
      createHash("sha256").update(bytes).digest("hex") === file.sha256,
    "File integrity check failed.",
    503,
  );
  return {
    id,
    name: file.name,
    size: file.size,
    sha256: file.sha256,
    contentBase64: file.data,
  };
}
export async function retainGeneratedFiles(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
  turnId: string,
  artifacts: {
    id: string;
    path: string;
    session_id: string;
    turn_id: string;
    size_bytes: number;
  }[],
  secrets: string[],
) {
  const { sessionId } = run;
  const files = artifacts.filter(
    (artifact) =>
      artifact.session_id === sessionId &&
      artifact.turn_id === turnId &&
      artifact.path.startsWith(directory),
  );
  // Most turns make no file.
  if (!sessionId || !files.length) return;
  const saved = await savedFiles(store, run.id);
  let count = generatedFileMetadata(saved).length;
  const skipped = new Set<string>();
  const sourceOf = ({ id }: { id: string }) => `generated-file:${id}`;
  const nameOf = ({ path }: { path: string }) => path.slice(directory.length);
  const wanted = files.filter((artifact) => {
    const source = sourceOf(artifact);
    if (saved.some((item) => item.trace?.source === source)) return false;
    const name = nameOf(artifact);
    if (!fileNameSchema.safeParse(name).success) {
      skipped.add(
        "An output filename was invalid; use a filename without folder paths.",
      );
      return false;
    }
    if (artifact.size_bytes > MAX_FILE_BYTES || artifact.size_bytes < 0) {
      skipped.add("A generated file exceeded the 1 MiB limit.");
      return false;
    }
    return true;
  });
  const evidenceFor = (artifact: (typeof files)[number], bytes: Buffer) => {
    const source = sourceOf(artifact);
    const name = nameOf(artifact);
    return {
      runId: run.id,
      phase: run.phase,
      kind: "generated_file" as const,
      contextId: sessionId,
      action: { action: "Generated file", path: artifact.path },
      observation: {
        artifactId: artifact.id,
        file: {
          name,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          data: bytes.toString("base64"),
        },
      },
      trace: {
        source,
        traceId: run.id.replaceAll("-", ""),
        spanId: createHash("sha256").update(source).digest("hex").slice(0, 16),
        type: "evidence" as const,
        name,
        status: "completed",
        timing: "observed" as const,
        sessionId,
        turnId,
      },
    };
  };
  // Download and store as many files as there are places left, all together. A
  // file that is left out gives its place to the next one.
  while (wanted.length) {
    if (count >= 4) {
      skipped.add("Only four generated files are retained per run.");
      break;
    }
    const batch = wanted.splice(0, 4 - count);
    const downloads = await Promise.allSettled(
      batch.map((artifact) =>
        api.artifactFile(sessionId, turnId, artifact.path, MAX_FILE_BYTES),
      ),
    );
    const ready: ReturnType<typeof evidenceFor>[] = [];
    let failure: { reason: unknown } | undefined;
    for (const [index, download] of downloads.entries())
      try {
        const artifact = batch[index]!;
        if (download.status === "rejected") throw download.reason;
        const bytes = download.value;
        ensure(
          bytes.length === artifact.size_bytes,
          "Generated file transfer was incomplete.",
          502,
        );
        if (
          secrets
            .filter(Boolean)
            .some(
              (secret) =>
                bytes.includes(Buffer.from(secret)) ||
                artifact.path.includes(secret),
            )
        )
          skipped.add(
            "A generated file contained a saved credential and was omitted.",
          );
        else ready.push(evidenceFor(artifact, bytes));
      } catch (reason) {
        // Keep the files before it. A retry continues there.
        failure = { reason };
        break;
      }
    // The existing trace-source identity and account transaction deduplicate
    // retries, including two dispatchers that finish the same download together.
    await store.withUploads(ready, async (uploads) => {
      for (const [index, evidence] of ready.entries())
        await store.transaction(async () => {
          const current = await savedFiles(store, run.id);
          if (
            current.some((item) => item.trace?.source === evidence.trace.source)
          )
            return;
          if (generatedFileMetadata(current).length >= 4) {
            skipped.add("Only four generated files are retained per run.");
            count = 4;
            return;
          }
          await store.insert("evidence", evidence, uploads[index]);
          count++;
        });
    });
    if (failure) throw failure.reason;
  }
  if (skipped.size) await store.event(run.id, [...skipped].join(" "));
}
