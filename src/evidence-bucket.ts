import { observe } from "./observability.ts";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketEncryptionCommand,
} from "@aws-sdk/client-s3";
import { ensure, UserError } from "./domain.ts";
import type { Evidence } from "./domain.ts";
import { digest } from "./secrets.ts";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";

// Evidence is JSON with embedded screenshots, so gzip stores it in less space.
// The hash covers the JSON text, so compression does not change saved hashes.
const compress = promisify(gzip);
const decompress = promisify(gunzip);
// Holds the largest recording as text, 4 MB, with its details. Requests that
// carry evidence share this limit; Vercel refuses bodies above 4.5 MB.
export const MAX_EVIDENCE_BYTES = 4_256_000;
// JSON text never starts with the gzip header, so older objects saved as
// plain JSON stay readable.
const compressed = (bytes: Uint8Array) =>
  bytes.length > 1 && bytes[0] === 0x1f && bytes[1] === 0x8b;

let client: S3Client | undefined;
function s3() {
  return (client ||= new S3Client({
    region: process.env.AWS_REGION,
    forcePathStyle: !!process.env.AWS_ENDPOINT_URL_S3,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 },
  }));
}
function bucket() {
  ensure(process.env.S3_BUCKET, "S3_BUCKET is required.", 503);
  return process.env.S3_BUCKET;
}

// Creates the evidence bucket on storage the operator runs, such as MinIO, and
// turns on default encryption. Safe to repeat. Storage can report ready before
// it accepts signed requests, so callers retry until it succeeds.
export async function prepareEvidenceBucket(
  storage: S3Client = s3(),
  name = bucket(),
) {
  try {
    await storage.send(new HeadBucketCommand({ Bucket: name }));
  } catch (error) {
    if (
      (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode !== 404
    )
      throw error;
    await storage.send(new CreateBucketCommand({ Bucket: name }));
  }
  await storage.send(
    new PutBucketEncryptionCommand({
      Bucket: name,
      ServerSideEncryptionConfiguration: {
        Rules: [
          { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
        ],
      },
    }),
  );
}
export async function putEvidence(
  owner: string,
  evidence: Evidence,
  deadline?: number,
) {
  return observe(
    "evidence.save",
    { runId: evidence.runId, evidenceId: evidence.id, phase: evidence.phase },
    () => saveEvidence(owner, evidence, deadline),
  );
}
function storageRequest(deadline: number | undefined, maximumMs: number) {
  const timeout =
    deadline === undefined
      ? maximumMs
      : Math.min(maximumMs, deadline - Date.now());
  ensure(timeout > 0, "Evidence storage deadline reached.", 503);
  return { abortSignal: AbortSignal.timeout(timeout) };
}
async function saveEvidence(
  owner: string,
  evidence: Evidence,
  deadline?: number,
) {
  const body = JSON.stringify(evidence),
    hash = digest(body);
  const key = `evidence/${digest(owner)}/${evidence.runId}/${evidence.id}.json`;
  await (deadline === undefined ? s3() : maintenanceS3()).send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: await compress(body),
      ContentType: "application/json",
      ContentEncoding: "gzip",
      ServerSideEncryption: "AES256",
      IfNoneMatch: "*",
    }),
    storageRequest(deadline, 15000),
  );
  return { key, hash };
}
export async function readEvidence(
  owner: string,
  runId: string,
  id: string,
  key: string,
  hash: string,
  deadline?: number,
  maxBytes = MAX_EVIDENCE_BYTES,
): Promise<Evidence> {
  ensure(
    key === `evidence/${digest(owner)}/${runId}/${id}.json`,
    "Invalid evidence reference.",
    500,
  );
  const response = await (deadline === undefined ? s3() : maintenanceS3())
    .send(
      new GetObjectCommand({ Bucket: bucket(), Key: key }),
      storageRequest(deadline, 15000),
    )
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "NoSuchKey")
        throw new UserError(
          "Evidence has expired. Finding summaries remain saved.",
          410,
        );
      throw error;
    });
  ensure(
    response.ContentLength !== undefined && response.ContentLength <= maxBytes,
    "Evidence is too large.",
    500,
  );
  const bytes = await response.Body?.transformToByteArray();
  ensure(bytes, "Evidence integrity check failed.", 500);
  const body = compressed(bytes)
    ? (
        await decompress(bytes, { maxOutputLength: maxBytes }).catch(
          (error: unknown) => {
            throw new UserError(
              error instanceof RangeError
                ? "Evidence is too large."
                : "Evidence integrity check failed.",
              500,
            );
          },
        )
      ).toString()
    : Buffer.from(bytes).toString();
  ensure(
    body && digest(body) === hash,
    "Evidence integrity check failed.",
    500,
  );
  return JSON.parse(body) as Evidence;
}

let deletionClient: S3Client | undefined;
function maintenanceS3() {
  // Durable attempt clocks own retries. Each call makes one bounded request.
  return (deletionClient ||= new S3Client({
    region: process.env.AWS_REGION,
    forcePathStyle: !!process.env.AWS_ENDPOINT_URL_S3,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 5000 },
  }));
}

export async function listRunEvidence(
  owner: string,
  runId: string,
  limit: number,
  cursor: string | null,
  deadline: number,
) {
  ensure(
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId),
    "Invalid evidence run.",
  );
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    "List between one and 100 evidence objects.",
  );
  ensure(deadline > Date.now(), "Evidence maintenance deadline reached.", 503);
  const prefix = `evidence/${digest(owner)}/${runId}/`;
  const response = await maintenanceS3().send(
    new ListObjectsV2Command({
      Bucket: bucket(),
      Prefix: prefix,
      MaxKeys: limit,
      ContinuationToken: cursor || undefined,
    }),
    {
      abortSignal: AbortSignal.timeout(
        Math.max(1, Math.min(5000, deadline - Date.now())),
      ),
    },
  );
  const objects = response.Contents || [];
  ensure(
    objects.length <= limit &&
      (!response.IsTruncated || response.NextContinuationToken),
    "Invalid evidence listing.",
    502,
  );
  const rows = objects.map((object) => {
    const key = object.Key || "";
    const id = key.slice(prefix.length, -5);
    ensure(
      key === `${prefix}${id}.json` &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
      "Invalid evidence listing key.",
      502,
    );
    return { runId, id, key };
  });
  return {
    rows,
    cursor: response.IsTruncated ? response.NextContinuationToken! : null,
  };
}

export async function deleteEvidenceBatch(
  owner: string,
  rows: { runId: string; id: string; key: string }[],
  deadline = Date.now() + 5000,
): Promise<{
  confirmed: Set<string>;
  rejected: { evidenceId: string; code: string }[];
  requestId?: string;
}> {
  // Callers bound the batch to 1-100 listed or stored UUID rows. Keep the owner
  // check: it stops a bad row from deleting another account's evidence.
  for (const row of rows)
    ensure(
      row.key === `evidence/${digest(owner)}/${row.runId}/${row.id}.json`,
      "Invalid evidence key.",
      500,
    );
  // Maintenance retries are journaled by the caller. Hidden SDK retries would
  // exceed its request allowance and let one unavailable account monopolize it.
  const response = await maintenanceS3().send(
    new DeleteObjectsCommand({
      Bucket: bucket(),
      Delete: { Quiet: false, Objects: rows.map(({ key }) => ({ Key: key })) },
    }),
    {
      abortSignal: AbortSignal.timeout(
        Math.max(1, Math.min(5000, deadline - Date.now())),
      ),
    },
  );
  const confirmed = new Set(response.Deleted?.map((item) => item.Key));
  return {
    confirmed: new Set(
      rows.filter((row) => confirmed.has(row.key)).map((row) => row.id),
    ),
    rejected: rows
      .filter((row) => !confirmed.has(row.key))
      .map((row) => ({
        evidenceId: row.id,
        code:
          response.Errors?.find((error) => error.Key === row.key)?.Code ||
          "UnconfirmedDeletion",
      })),
    requestId: response.$metadata.requestId,
  };
}

// Small operational records, such as dispatch pacing, live beside evidence so
// they need no new bucket or permission. Owner prefixes are hex digests, so
// this name never collides with customer evidence.
// The cron waits on these calls, so a slow store must not hold it up.
const OPERATIONS_TIMEOUT_MS = 3000;
const operationsKey = (name: string) => `evidence/__operations__/${name}.json`;
export async function readOperationsRecord<T>(
  name: string,
): Promise<T | undefined> {
  try {
    const response = await s3().send(
      new GetObjectCommand({ Bucket: bucket(), Key: operationsKey(name) }),
      { abortSignal: AbortSignal.timeout(OPERATIONS_TIMEOUT_MS) },
    );
    return JSON.parse((await response.Body!.transformToString()) || "null");
  } catch (error) {
    if (
      (error as { name?: string }).name === "NoSuchKey" ||
      (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode === 404
    )
      return undefined;
    throw error;
  }
}
export async function writeOperationsRecord(name: string, value: unknown) {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: operationsKey(name),
      Body: JSON.stringify(value),
      ContentType: "application/json",
      ServerSideEncryption: "AES256",
    }),
    { abortSignal: AbortSignal.timeout(OPERATIONS_TIMEOUT_MS) },
  );
}
