import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { runCost } from "../src/costs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { runLimits } from "../src/run-limits.ts";
import type { Run } from "../src/domain.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const code = z.string().regex(/^[A-Z0-9]+-[1-9]\d*$/);
const observation = z
  .strictObject({
    id: z.uuid(),
    source: z.uuid(),
    at: z.iso.datetime().optional(),
    actor: z.enum(["human", "worker", "provider", "maintainer"]),
    code: code.optional(),
    miss: z.uuid().optional(),
    verdict: z
      .enum(["confirmed", "false_positive", "duplicate", "inconclusive"])
      .optional(),
    reason: z
      .enum([
        "reproduced",
        "code_review",
        "existing_report",
        "not_reproduced",
        "insufficient_evidence",
      ])
      .optional(),
    usefulness: z.enum(["useful", "not_useful", "mixed"]).optional(),
    acceptance: z
      .enum(["accepted", "partially_accepted", "rejected"])
      .optional(),
    reviewer: z.uuid().optional(),
    input: z.uuid().optional(),
    corrected: z.uuid().optional(),
    original: z.uuid().optional(),
    submitted: z.union([sha, z.uuid()]).optional(),
    change: z
      .enum(["kept", "extended", "changed", "narrowed", "replaced"])
      .optional(),
    tests: z.enum(["passed", "failed", "partial", "not_run"]).optional(),
    pull: z
      .string()
      .regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/)
      .optional(),
    review: z
      .enum(["approved", "changes_requested", "commented", "dismissed"])
      .optional(),
    outcome: z.enum(["open", "closed", "merged", "private_report"]).optional(),
  })
  .refine((v) => !!v.code !== !!v.miss && !!v.verdict === !!v.reason);
const marker = z.strictObject({
  internal: z.literal(true),
  run: z.uuid(),
  project: z.uuid(),
  commit: sha,
  source: z.uuid(),
  versions: z.strictObject({
    lux: sha.optional(),
    prompt: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  checks: z.array(z.uuid()).default([]),
  observations: z.array(observation),
});
export const manifest = z
  .array(marker)
  .min(1)
  .refine((rows) => {
    const ids = rows.flatMap((r) => r.observations.map((o) => o.id));
    return (
      new Set(ids).size === ids.length &&
      new Set(rows.flatMap((r) => [r.run, ...r.checks])).size ===
        rows.reduce((n, r) => n + 1 + r.checks.length, 0)
    );
  });

function checkIdentity(run: Run) {
  if (run.nativeCheck && run.fixCheck) throw Error("Check identity mismatch");
  return run.nativeCheck ?? run.fixCheck;
}

async function snapshot(store: PostgresStore, run: Run) {
  const cost = await runCost(store, run);
  const complete =
    cost.status === "estimated" &&
    cost.modelUsage.length > 0 &&
    cost.modelUsage.every(
      (m) => m.state === "estimated" && m.estimatedMicros !== null,
    );
  return {
    project: run.snapshot.project.id,
    finding: checkIdentity(run)?.findingId,
    checkResult: run.fixResult?.status,
    commit: run.investigation?.commit,
    model: run.model,
    mode: run.snapshot.agent.mode,
    ...runLimits(run),
    maxFindings: run.snapshot.agent.maxFindings,
    created: run.createdAt,
    started: run.vanillaStartedAt,
    completed: run.completedAt,
    state: run.state,
    reportVersion: run.agentReportVersion,
    promptDigest: run.prompts
      ? createHash("sha256")
          .update(JSON.stringify([run.prompts.explore, run.prompts.verify]))
          .digest("hex")
      : undefined,
    tested: run.coverage?.tested.length,
    untested: run.coverage?.notTested.length,
    costStatus:
      !complete && cost.status === "estimated" ? "incomplete" : cost.status,
    estimatedUsdMicros: complete ? cost.totalEstimatedMicros : null,
    tokens:
      complete &&
      cost.modelUsage.every(
        (m) => m.tokens.input !== null && m.tokens.output !== null,
      )
        ? {
            ...cost.tokens,
            cachedInput: cost.modelUsage.every(
              (m) => m.tokens.cachedInput !== null,
            )
              ? cost.tokens.cachedInput
              : null,
          }
        : null,
  };
}

export async function capture(
  pool: Pool,
  owner: string,
  input: unknown,
  apply = false,
) {
  const rows = manifest.parse(input);
  const store = new PostgresStore(owner, pool);
  return store.transaction(async () => {
    if (!apply) await store.query("SET TRANSACTION READ ONLY");
    const access = await store.query(
      "SELECT pg_has_role(current_user,nspowner,'USAGE') AS admin FROM pg_namespace WHERE nspname='lux_benchmarks'",
    );
    if (!access.rows[0]?.admin) throw Error("Benchmark administrator required");
    let findings = 0;
    for (const row of rows) {
      const {
        rows: [record],
      } = await store.query(
        "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
        [owner, row.run],
      );
      const run: Run = record?.data;
      if (
        !run ||
        checkIdentity(run) ||
        run.id !== row.run ||
        run.snapshot.project.id !== row.project ||
        run.investigation?.commit !== row.commit
      )
        throw Error("Run identity mismatch");
      const facts = await snapshot(store, run);
      const found = await store.query(
        "SELECT id,data->>'code' AS code FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2",
        [owner, row.run],
      );
      findings += found.rows.length;
      const params = [owner, row.run, row.source, row.versions, facts];
      const conflict = await store.query(
        `SELECT 1 FROM lux_benchmarks.runs WHERE run_id=$2 AND
 (owner<>$1 OR source<>$3 OR NOT versions <@ $4::jsonb)`,
        params.slice(0, 4),
      );
      if (conflict.rowCount) throw Error("Conflicting marker");
      if (apply)
        await store.query(
          `INSERT INTO lux_benchmarks.runs(owner,run_id,source,versions,facts)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(run_id) DO UPDATE SET facts=excluded.facts,versions=excluded.versions,refreshed_at=now()
 WHERE lux_benchmarks.runs.owner=excluded.owner AND (lux_benchmarks.runs.facts IS DISTINCT FROM excluded.facts OR lux_benchmarks.runs.versions<>excluded.versions)`,
          params,
        );
      for (const check of row.checks) {
        const {
          rows: [record],
        } = await store.query(
          "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, check],
        );
        const child: Run = record?.data;
        const identity = child && checkIdentity(child);
        if (
          !child ||
          child.id !== check ||
          child.snapshot.project.id !== row.project ||
          identity?.sourceRunId !== run.id ||
          !found.rows.some((f) => f.id === identity?.findingId)
        )
          throw Error("Check identity mismatch");
        const data = await snapshot(store, child);
        if (apply)
          await store.query(
            `INSERT INTO lux_benchmarks.checks(owner,run_id,check_id,facts) VALUES($1,$2,$3,$4)
 ON CONFLICT(check_id) DO UPDATE SET facts=excluded.facts WHERE lux_benchmarks.checks.owner=excluded.owner AND lux_benchmarks.checks.run_id=excluded.run_id AND lux_benchmarks.checks.facts IS DISTINCT FROM excluded.facts`,
            [owner, row.run, check, data],
          );
      }
      for (const event of row.observations) {
        const matches = found.rows.filter((f) => f.code === event.code);
        if (event.code && matches.length !== 1)
          throw Error("Finding identity mismatch");
        const values = [
          owner,
          row.run,
          event.id,
          event.code ? matches[0]!.id : null,
          event,
        ];
        const prior = await store.query(
          `SELECT owner=$1 AND run_id=$2 AND finding_id IS NOT DISTINCT FROM $4 AND observation=$5 AS same
 FROM lux_benchmarks.observations WHERE event_id=$3`,
          values,
        );
        if (prior.rowCount && !prior.rows[0]!.same)
          throw Error("Conflicting observation");
        if (apply && !prior.rowCount)
          await store.query(
            "INSERT INTO lux_benchmarks.observations(owner,run_id,event_id,finding_id,observation) VALUES($1,$2,$3,$4,$5)",
            values,
          );
      }
    }
    return { runs: rows.length, findings, apply };
  });
}

if (import.meta.main) {
  const [file, mode, ...extra] = process.argv.slice(2);
  const owner = process.env.LUX_BENCHMARK_OWNER;
  const connectionString = process.env.LUX_BENCHMARK_DATABASE_URL;
  if (
    !file ||
    extra.length ||
    !["--validate", "--dry-run", "--apply"].includes(mode ?? "")
  )
    throw Error("Expected FILE and --validate, --dry-run or --apply");
  const rows = await readFile(file, "utf8").then((text) => {
    try {
      return manifest.parse(JSON.parse(text));
    } catch {
      throw Error("Invalid benchmark manifest");
    }
  });
  if (mode === "--validate")
    console.log({
      runs: rows.length,
      findings: rows.reduce(
        (n, r) =>
          n + new Set(r.observations.map((o) => o.code).filter(Boolean)).size,
        0,
      ),
    });
  else {
    if (!owner || !connectionString)
      throw Error("Missing benchmark database or owner");
    const pool = new Pool({ connectionString });
    try {
      console.log(await capture(pool, owner, rows, mode === "--apply"));
    } finally {
      await pool.end();
    }
  }
}
