import { observe } from "./observability.ts";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { ensure, UserError } from "./domain.ts";
import type { Evidence } from "./domain.ts";
import { digest } from "./secrets.ts";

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
export async function putEvidence(owner: string, evidence: Evidence) {
  return observe(
    "evidence.save",
    { runId: evidence.runId, evidenceId: evidence.id, phase: evidence.phase },
    () => saveEvidence(owner, evidence),
  );
}
async function saveEvidence(owner: string, evidence: Evidence) {
  const body = JSON.stringify(evidence),
    hash = digest(body);
  const key = `evidence/${digest(owner)}/${evidence.runId}/${evidence.id}.json`;
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: "application/json",
      ServerSideEncryption: "AES256",
      IfNoneMatch: "*",
    }),
    { abortSignal: AbortSignal.timeout(15000) },
  );
  return { key, hash };
}
export async function readEvidence(
  owner: string,
  runId: string,
  id: string,
  key: string,
  hash: string,
): Promise<Evidence> {
  ensure(
    key === `evidence/${digest(owner)}/${runId}/${id}.json`,
    "Invalid evidence reference.",
    500,
  );
  const response = await s3()
    .send(new GetObjectCommand({ Bucket: bucket(), Key: key }), {
      abortSignal: AbortSignal.timeout(15000),
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "NoSuchKey")
        throw new UserError(
          "Evidence has expired. Finding summaries remain saved.",
          410,
        );
      throw error;
    });
  ensure(
    response.ContentLength !== undefined && response.ContentLength <= 4_256_000,
    "Evidence is too large.",
    500,
  );
  const body = await response.Body?.transformToString();
  ensure(
    body && digest(body) === hash,
    "Evidence integrity check failed.",
    500,
  );
  return JSON.parse(body) as Evidence;
}
export async function deleteEvidence(
  owner: string,
  runId: string,
  id: string,
  key: string,
) {
  ensure(
    key === `evidence/${digest(owner)}/${runId}/${id}.json`,
    "Invalid evidence key.",
    500,
  );
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }), {
    abortSignal: AbortSignal.timeout(5000),
  });
}

let deletionClient: S3Client | undefined;
export async function deleteEvidenceBatch(
  owner: string,
  rows: { runId: string; id: string; key: string }[],
  deadline = Date.now() + 5000,
): Promise<{
  confirmed: Set<string>;
  rejected: { evidenceId: string; code: string }[];
  requestId?: string;
}> {
  ensure(
    rows.length > 0 && rows.length <= 100,
    "Delete between one and 100 evidence objects.",
  );
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  for (const row of rows)
    ensure(
      uuid.test(row.runId) &&
        uuid.test(row.id) &&
        row.key === `evidence/${digest(owner)}/${row.runId}/${row.id}.json`,
      "Invalid evidence key.",
      500,
    );
  ensure(deadline > Date.now(), "Evidence maintenance deadline reached.", 503);
  // Maintenance retries are journaled by the caller. Hidden SDK retries would
  // exceed its request allowance and let one unavailable account monopolize it.
  deletionClient ||= new S3Client({
    region: process.env.AWS_REGION,
    forcePathStyle: !!process.env.AWS_ENDPOINT_URL_S3,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 5000 },
  });
  const response = await deletionClient.send(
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
