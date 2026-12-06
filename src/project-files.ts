import { requireProjectAccessIdle } from "./project-access.ts";
import { createHash } from "node:crypto";
import * as z from "zod";
import { ensure } from "./domain.ts";
import { openRecord, sealRecord } from "./secrets.ts";
import type { PostgresStore } from "./postgres.ts";

export const MAX_FILE_BYTES = 1048576;
export const fileNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/);
export const uploadSchema = z
  .object({
    fileId: z.string().uuid().toLowerCase(),
    name: fileNameSchema,
    contentBase64: z
      .string()
      .max(1398104)
      .refine((value) => {
        const bytes = Buffer.from(value, "base64");
        return (
          bytes.length <= MAX_FILE_BYTES && bytes.toString("base64") === value
        );
      }, "Use canonical base64 for a file of at most 1 MiB."),
  })
  .strict();
export const deleteFileSchema = z
  .object({ fileId: z.string().uuid() })
  .strict();
export type FileMetadata = {
  id: string;
  name: string;
  size: number;
  sha256: string;
};
const context = (store: PostgresStore, projectId: string, id: string) =>
  `${store.owner}:${projectId.toLowerCase()}:file:${id.toLowerCase()}`;
const columns = "id,name,size,sha256";
type StoredFile = FileMetadata & { project_id: string; value: string };

function decodeFile(store: PostgresStore, row: StoredFile) {
  fileNameSchema.parse(row.name);
  const contentBase64 = openRecord(
    row.value,
    context(store, row.project_id, row.id),
  );
  const bytes = Buffer.from(contentBase64, "base64");
  ensure(
    bytes.length === row.size &&
      createHash("sha256").update(bytes).digest("hex") === row.sha256,
    "File integrity check failed.",
    503,
  );
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    sha256: row.sha256,
    contentBase64,
  };
}

export async function listProjectFiles(
  store: PostgresStore,
  projectId: string,
): Promise<FileMetadata[]> {
  await store.get("project", projectId);
  return (
    await store.query(
      `SELECT ${columns} FROM lux_files WHERE owner=$1 AND project_id=$2 ORDER BY created_at,id`,
      [store.owner, projectId],
    )
  ).rows;
}
export async function readProjectFile(store: PostgresStore, id: string) {
  z.string().uuid().parse(id);
  const row = (
    await store.query(
      `SELECT ${columns},project_id,value FROM lux_files WHERE owner=$1 AND id=$2`,
      [store.owner, id],
    )
  ).rows[0];
  ensure(row, "File not found.", 404);
  await store.get("project", row.project_id);
  return decodeFile(store, row);
}
export async function uploadProjectFile(
  store: PostgresStore,
  projectId: string,
  input: unknown,
) {
  const data = uploadSchema.parse(input),
    bytes = Buffer.from(data.contentBase64, "base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return store.transaction(async () => {
    await store.get("project", projectId);
    const existing = (
      await store.query(
        `SELECT ${columns},project_id FROM lux_files WHERE owner=$1 AND id=$2`,
        [store.owner, data.fileId],
      )
    ).rows[0];
    if (existing) {
      ensure(
        existing.project_id === projectId &&
          existing.name === data.name &&
          existing.sha256 === sha256,
        "This file ID already contains a different upload.",
        409,
      );
      return {
        id: existing.id,
        name: existing.name,
        size: existing.size,
        sha256: existing.sha256,
      };
    }
    const count = (
      await store.query(
        "SELECT count(*)::int AS total, count(*) FILTER(WHERE project_id=$2)::int AS project FROM lux_files WHERE owner=$1",
        [store.owner, projectId],
      )
    ).rows[0]!;
    ensure(
      count.total < 20 && count.project < 10,
      "Remove an uploaded file first. Limits are 10 per project and 20 per account.",
      409,
    );
    await store.query(
      "INSERT INTO lux_files(owner,id,project_id,name,size,sha256,value) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [
        store.owner,
        data.fileId,
        projectId,
        data.name,
        bytes.length,
        sha256,
        sealRecord(data.contentBase64, context(store, projectId, data.fileId)),
      ],
    );
    return { id: data.fileId, name: data.name, size: bytes.length, sha256 };
  });
}
export async function deleteProjectFile(
  store: PostgresStore,
  projectId: string,
  input: unknown,
) {
  const { fileId } = deleteFileSchema.parse(input);
  return store.transaction(async () => {
    await store.get("project", projectId);
    await requireProjectAccessIdle(store, projectId);
    await store.query(
      "DELETE FROM lux_files WHERE owner=$1 AND project_id=$2 AND id=$3",
      [store.owner, projectId, fileId],
    );
    return { removed: true };
  });
}
export async function requireSelectedInputFiles(
  store: PostgresStore,
  projectId: string,
  ids: string[] = [],
) {
  if (!ids.length) return;
  await store.get("project", projectId);
  const rows = await store.query(
    "SELECT id FROM lux_files WHERE owner=$1 AND project_id=$2 AND id=ANY($3::uuid[])",
    [store.owner, projectId, ids],
  );
  ensure(
    rows.rowCount === ids.length,
    "A selected file was removed. Update the agent's selection.",
    409,
  );
}
export async function resolveInputFiles(
  store: PostgresStore,
  projectId: string,
  ids: string[] = [],
) {
  if (!ids.length) return [];
  z.array(z.string().uuid()).parse(ids);
  await store.get("project", projectId);
  const rows = await store.query(
    `SELECT ${columns},project_id,value FROM lux_files WHERE owner=$1 AND project_id=$2 AND id=ANY($3::uuid[])`,
    [store.owner, projectId, ids],
  );
  ensure(
    rows.rowCount === ids.length,
    "A selected file was removed. Update the agent's selection.",
    409,
  );
  const files = new Map(
    (rows.rows as StoredFile[]).map((row) => [row.id, row]),
  );
  return ids.map((id) => {
    const file = decodeFile(store, files.get(id.toLowerCase())!);
    return {
      type: "inline" as const,
      path: `/workspace/inputs/${id}/${file.name}`,
      data: file.contentBase64,
    };
  });
}

export async function reencryptFiles(store: PostgresStore) {
  return store.transaction(async () => {
    const files = (
      await store.query(
        "SELECT id,project_id,value FROM lux_files WHERE owner=$1",
        [store.owner],
      )
    ).rows;
    for (const file of files) {
      const aad = context(store, file.project_id, file.id);
      await store.query(
        "UPDATE lux_files SET value=$3 WHERE owner=$1 AND id=$2",
        [store.owner, file.id, sealRecord(openRecord(file.value, aad), aad)],
      );
    }
    return { rotated: files.length };
  });
}
