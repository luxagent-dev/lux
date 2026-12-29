import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as z from "zod";
import { Pool } from "pg";
import { withDatabaseClient } from "../src/database-client.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const time = z.iso.datetime({ offset: true });
const evidence = z
  .string()
  .max(300)
  .regex(
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/[1-9]\d*(?:#(?:issuecomment-|pullrequestreview-|discussion_r)\d+)?|commit\/[a-f0-9]{40})$/,
  )
  .refine((value) => new URL(value).href === value);
const annotation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("revert"),
    revision: sha,
    at: time,
    evidence,
  }),
  z.strictObject({
    kind: z.literal("correction"),
    revision: sha,
    at: time,
    evidence,
    category: z.enum([
      "diagnosis",
      "implementation",
      "tests",
      "scope",
      "other",
    ]),
  }),
  z.strictObject({
    kind: z.literal("rejection"),
    closedAt: time,
    at: time,
    evidence,
    reason: z.enum([
      "duplicate",
      "already-fixed",
      "by-design",
      "not-reproduced",
      "scope",
      "policy",
      "quality",
      "other",
    ]),
  }),
]);
const credit = z.discriminatedUnion("basis", [
  z.strictObject({
    basis: z.literal("unverified"),
    generator: z.enum(["claude-code", "unknown"]),
  }),
  z.strictObject({
    basis: z.literal("explicit"),
    discovery: z.enum(["lux", "other", "unknown"]),
    fix: z.enum(["lux", "claude-code", "claude-coauthor", "other", "unknown"]),
    evidence,
    investigationRun: z.uuid().optional(),
    finding: z.uuid().optional(),
  }),
  z.strictObject({
    basis: z.literal("lux-repair"),
    finding: z.uuid(),
    repairRun: z.uuid(),
    template: evidence,
  }),
]);
const catalog = z
  .array(
    z.strictObject({
      url: evidence.regex(
        /^https:\/\/github\.com\/[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}\/pull\/[1-9]\d{0,8}$/i,
      ),
      context: z.enum(["organic", "demo", "pilot", "unknown"]),
      submitter: z.enum(["contributor", "lux-app", "unknown"]),
      credit,
      annotations: z.array(annotation).max(100).default([]),
    }),
  )
  .min(1)
  .max(5000);

export function parseCatalog(input: unknown) {
  const parsed = catalog.safeParse(input);
  if (
    !parsed.success ||
    new Set(parsed.data.map((entry) => entry.url.toLowerCase())).size !==
      parsed.data.length
  )
    throw new Error("Invalid or duplicate catalog entry.");
  return parsed.data.map(({ url, context, credit, annotations }) => {
    const [, org, repo, , number] = new URL(url).pathname.split("/");
    const explicit = credit.basis === "explicit" ? credit : undefined;
    const repair = credit.basis === "lux-repair" ? credit : undefined;
    return {
      repository: (org + "/" + repo).toLowerCase(),
      number: Number(number),
      context,
      discovery: explicit?.discovery ?? (repair ? "lux" : "unknown"),
      fix: explicit?.fix ?? (repair ? "lux" : "unknown"),
      evidence: explicit?.evidence ?? repair?.template,
      finding: explicit?.finding ?? repair?.finding,
      investigation: explicit?.investigationRun,
      repair: repair?.repairRun,
      annotations,
    };
  });
}

// A conflicting import never replaces earlier credit or resets polling.
// All changes commit together. Dry runs need no database or network.
export async function importCatalog(
  entries: ReturnType<typeof parseCatalog>,
  pool?: Pool,
) {
  const counts = { entries: entries.length, inserted: 0, annotations: 0 };
  if (!pool) return counts;
  await withDatabaseClient(pool, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('lux-public-catalog',0))",
      );
      for (const row of entries) {
        const values = [
          row.repository,
          row.number,
          row.context,
          row.discovery,
          row.fix,
          row.evidence,
          row.finding,
          row.investigation,
          row.repair,
        ];
        const added = await client.query(
          `INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,evidence,external_finding,external_investigation,external_repair)
 VALUES('__public_catalog__',$1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
          values,
        );
        counts.inserted += added.rowCount || 0;
        const pull =
          added.rows[0] ??
          (
            await client.query(
              `SELECT id FROM lux_outcome_pulls WHERE owner='__public_catalog__' AND repository=$1 AND number=$2
 AND context=$3 AND discovery=$4 AND fix=$5 AND evidence IS NOT DISTINCT FROM $6 AND external_finding IS NOT DISTINCT FROM $7
 AND external_investigation IS NOT DISTINCT FROM $8 AND external_repair IS NOT DISTINCT FROM $9`,
              values,
            )
          ).rows[0];
        if (!pull)
          throw new Error("Catalog attribution conflicts with a saved entry.");
        for (const a of row.annotations) {
          const detail = [
            pull.id,
            a.evidence,
            a.kind,
            a.at,
            a.kind === "rejection" ? null : a.revision,
            a.kind === "rejection" ? a.closedAt : null,
            a.kind === "rejection"
              ? a.reason
              : a.kind === "correction"
                ? a.category
                : "unknown",
          ];
          const result = await client.query(
            `INSERT INTO lux_outcome_decisions(pull_id,evidence,kind,occurred_at,revision,closed_at,reason)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
            detail,
          );
          if (
            !result.rowCount &&
            !(
              await client.query(
                `SELECT FROM lux_outcome_decisions WHERE pull_id=$1 AND evidence=$2 AND kind=$3 AND occurred_at=$4
 AND revision IS NOT DISTINCT FROM $5 AND closed_at IS NOT DISTINCT FROM $6 AND reason=$7`,
                detail,
              )
            ).rowCount
          )
            throw new Error("Conflicting decision.");
          counts.annotations += result.rowCount || 0;
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  return counts;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [file, mode = "--dry-run", ...extra] = process.argv.slice(2);
  let pool: Pool | undefined;
  try {
    if (
      !file ||
      !["--dry-run", "--apply"].includes(mode) ||
      extra.length ||
      (await stat(file)).size > 5000000
    )
      throw new Error();
    const entries = parseCatalog(JSON.parse(await readFile(file, "utf8")));
    if (mode === "--apply") {
      const connectionString = process.env.LUX_OUTCOME_DATABASE_URL;
      if (!connectionString) throw new Error();
      pool = new Pool({ connectionString, max: 1 });
    }
    console.log(
      JSON.stringify({ mode, ...(await importCatalog(entries, pool)) }),
    );
  } catch {
    console.error(
      "Import failed. Check the file, mode, catalog conflicts and database settings.",
    );
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
