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
  for (const artifact of files) {
    const source = `generated-file:${artifact.id}`;
    if (saved.some((item) => item.trace?.source === source)) continue;
    const name = artifact.path.slice(directory.length);
    if (!fileNameSchema.safeParse(name).success) {
      skipped.add(
        "An output filename was invalid; use a filename without folder paths.",
      );
      continue;
    }
    if (artifact.size_bytes > MAX_FILE_BYTES || artifact.size_bytes < 0) {
      skipped.add("A generated file exceeded the 1 MiB limit.");
      continue;
    }
    if (count >= 4) {
      skipped.add("Only four generated files are retained per run.");
      continue;
    }
    const bytes = await api.artifactFile(
      sessionId,
      turnId,
      artifact.path,
      MAX_FILE_BYTES,
    );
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
    ) {
      skipped.add(
        "A generated file contained a saved credential and was omitted.",
      );
      continue;
    }
    // The existing trace-source identity and account transaction deduplicate
    // retries, including two dispatchers that finish the same download together.
    await store.transaction(async () => {
      const current = await savedFiles(store, run.id);
      if (current.some((item) => item.trace?.source === source)) return;
      if (generatedFileMetadata(current).length >= 4) {
        skipped.add("Only four generated files are retained per run.");
        count = 4;
        return;
      }
      await store.insert("evidence", {
        runId: run.id,
        phase: run.phase,
        kind: "generated_file",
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
          spanId: createHash("sha256")
            .update(source)
            .digest("hex")
            .slice(0, 16),
          type: "evidence",
          name,
          status: "completed",
          timing: "observed",
          sessionId,
          turnId,
        },
      });
      count++;
    });
  }
  if (skipped.size) await store.event(run.id, [...skipped].join(" "));
}
