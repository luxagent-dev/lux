import { recordPublication } from "./outcome-publication.ts";
import { currentModel } from "./models.ts";
import { LEGACY_SCREENSHOT_BYTES } from "./screenshot-budget.ts";
import { recordRunAttribution, financialRunFields } from "./run-attribution.ts";
import {
  dataPrivacy,
  retainedEvidence,
  requireRunDataWritable,
} from "./workspace-data.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";
import { saveAutomationGrant } from "./automation-grants.ts";
import { auditWorkspaceMutation } from "./workspace-audit-events.ts";
import type { AuditedResource } from "./workspace-audit-events.ts";
import {
  isCustomerOperation,
  requireAccountNotDeleted,
} from "./account-status.ts";
import type { QueryResult } from "pg";
import { observe, type TelemetryAttributes } from "./observability.ts";
import {
  readKnownFindings,
  finalizeFinding,
  bumpFindingRevision,
} from "./finding-history.ts";
import type {
  HistoryRun,
  KnownFindingsQuery,
  FindingVerdict,
} from "./finding-history.ts";
import {
  queueNotReproduced,
  queueReportedFinding,
  queueRunNotifications,
  queueScheduleCompletion,
} from "./outgoing-webhook.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID, createHash } from "node:crypto";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import {
  countChangedRows,
  mutatesRows,
  withDatabaseClient,
} from "./database-client.ts";
import { log, withLogContext } from "./operational-logs.ts";
import {
  databaseTimeouts,
  requireRestrictedDatabase,
} from "./database-permissions.ts";
import type {
  RunCheck,
  Storage,
  TraceCursor,
  RunSelection,
  RunRecordSelection,
  StagedEvidence,
} from "./storage.ts";
import { ACTIVE, ensure, evidenceSummary, traceStepSchema } from "./domain.ts";
import type { Records, RecordBase, Run } from "./domain.ts";
import {
  deleteEvidenceBatch,
  putEvidence,
  readEvidence,
} from "./evidence-bucket.ts";
import { expiredRun } from "./evidence-retention.ts";
import { queueDiscordRunThread } from "./discord-run-threads.ts";
import { queueSlackRunThread } from "./slack-run-threads.ts";
import { seal, digest } from "./secrets.ts";
import {
  canTransitionRun,
  runFinished,
  terminalRun,
} from "./run-transitions.ts";

let pool: Pool | undefined;
let migrationPool: Pool | undefined;
const runBookkeeping = new Set([
  "vanillaCheckedAt",
  "nativeLastReconciledAt",
  "nativeReconciliationFailures",
  "repairFeedbackCheckedAt",
]);
// Reading a finding leaves it, and its place in the queue, as it was.
const findingBookkeeping = new Set(["readBy"]);
const validId = (id: string) =>
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
export function database() {
  const url = process.env.LUX_RUNTIME_DATABASE_URL || process.env.DATABASE_URL;
  ensure(url, "DATABASE_URL is required.", 503);
  if (pool) return pool;
  pool = countChangedRows(createDatabasePool(url));
  return pool;
}
export function migrationDatabase() {
  const url =
    process.env.LUX_MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  ensure(url, "Migration database credentials are required.", 503);
  return (migrationPool ||= createDatabasePool(url, 1));
}
function createDatabasePool(url: string, max = 5) {
  const connectionUrl = new URL(url);
  if (
    connectionUrl.searchParams.get("uselibpqcompat") !== "true" &&
    ["prefer", "require", "verify-ca"].includes(
      connectionUrl.searchParams.get("sslmode") || "",
    )
  ) {
    // Name pg's existing verification behavior explicitly, without its warning.
    connectionUrl.searchParams.set("sslmode", "verify-full");
    url = connectionUrl.toString();
  }
  const connection = new Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 10000,
    statement_timeout: databaseTimeouts.statementMs,
    idle_in_transaction_session_timeout: databaseTimeouts.idleInTransactionMs,
    query_timeout: 12000,
    idleTimeoutMillis: 10000,
  });
  connection.on("error", () => log.error("Idle database connection closed."));
  return connection;
}
export async function requireRuntimeDatabase() {
  // Opting in to a dedicated URL enables the privilege check. Existing hosted
  // installations keep working until their operator provisions and switches it.
  if (process.env.LUX_RUNTIME_DATABASE_URL)
    await requireRestrictedDatabase(database());
}
// How many trace steps upload at once.
const TRACE_UPLOADS = 10;
// Why a run ended badly, for its platform log line. A blocked run's error holds
// text the agent wrote about the tested app, so only the fixed reason is logged.
function runOutcome(run: Run): TelemetryAttributes["outcome"] {
  if (!["failed", "blocked"].includes(run.state)) return undefined;
  return {
    reason: run.stopReason,
    ...(run.state === "failed" ? { failure: run.error } : {}),
    agentId: run.agentId,
    model: run.model,
  };
}
type Transaction = {
  client: PoolClient;
  accountLocked: boolean;
  mutated: boolean;
  resources: AuditedResource[];
  resourceCount: number;
  // The request whose access was checked under this transaction's lock.
  checkedAccess?: { request?: WorkspaceRequest };
};
export class PostgresStore implements Storage {
  readonly owner: string;
  readonly pool: Pool;
  private context = new AsyncLocalStorage<Transaction>();
  constructor(owner: string, connection = database()) {
    ensure(owner.length > 0 && owner.length < 200, "Invalid account.", 401);
    this.owner = owner;
    this.pool = connection;
  }
  async query(sql: string, values: unknown[] = []): Promise<QueryResult> {
    if (process.env.LUX_RUNTIME_DATABASE_URL)
      await requireRestrictedDatabase(this.pool);
    const mutation = mutatesRows(sql);
    if (isCustomerOperation() && !this.context.getStore() && mutation)
      return this.transaction(() => this.query(sql, values));
    const transaction = this.context.getStore();
    if (
      transaction &&
      mutation &&
      !/^INSERT INTO lux_workspace_audit\b/i.test(sql.trim())
    )
      transaction.mutated = true;
    return observe(
      "db.query",
      {
        operation: sql.trim().split(/\s+/, 1)[0]?.toUpperCase(),
        outcome: {
          // Table names only. The statement itself never goes to the logs.
          tables: [...new Set(sql.match(/\blux_[a-z_]+\b/g))]
            .slice(0, 5)
            .join(", "),
          // None was free, so the time includes opening one or waiting for one.
          waitedForConnection: !transaction && this.pool.idleCount === 0,
        },
      },
      () => (this.context.getStore()?.client || this.pool).query(sql, values),
    );
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const held = this.context.getStore();
    if (!held) return this.underLock(() => this.lockAccount().then(fn));
    // The first transaction in withLock's work takes the account lock.
    if (!held.accountLocked) await this.lockAccount();
    return fn();
  }
  // Lets one caller at a time do the work with this name, and leaves the rest of
  // the account free. The work can use this store: it runs on the connection
  // that holds the lock. What it writes is saved when it ends. Never call this
  // inside a transaction: the account lock always comes second.
  async withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
    ensure(!this.context.getStore(), "A transaction can't take this lock.");
    return this.underLock(async () => {
      await this.query("SELECT pg_advisory_xact_lock(hashtext($1))", [name]);
      return work();
    });
  }
  // Like withLock, for work that never takes the account lock itself. A
  // transaction can use it too: nobody who has this lock waits for the account.
  async withOwnLock<T>(name: string, work: () => Promise<T>): Promise<T> {
    if (!this.context.getStore()) return this.withLock(name, work);
    await this.query("SELECT pg_advisory_xact_lock(hashtext($1))", [name]);
    return work();
  }
  // Serialize account commands and admission checks, not external test work.
  private async lockAccount() {
    const transaction = this.context.getStore()!;
    await transaction.client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [this.owner],
    );
    transaction.accountLocked = true;
    if (!isCustomerOperation()) return;
    await requireAccountNotDeleted(this);
    transaction.checkedAccess = { request: currentWorkspaceRequest() };
  }
  private async underLock<T>(work: () => Promise<T>): Promise<T> {
    if (process.env.LUX_RUNTIME_DATABASE_URL)
      await requireRestrictedDatabase(this.pool);
    return withDatabaseClient(this.pool, async (client) => {
      try {
        await client.query("BEGIN");
        const transaction: Transaction = {
          client,
          accountLocked: false,
          mutated: false,
          resources: [],
          resourceCount: 0,
        };
        const result = await this.context.run(transaction, async () => {
          const value = await work();
          if (transaction.mutated && isCustomerOperation())
            await auditWorkspaceMutation(
              this,
              currentWorkspaceRequest(),
              transaction.resources,
              transaction.resourceCount,
            );
          return value;
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        // A disconnected backend already rolled back. Preserve the operation's
        // error if rollback cannot reach it; the client lease discards failures.
        try {
          await client.query("ROLLBACK");
        } catch {
          /* The original failure is authoritative. */
        }
        throw error;
      }
    });
  }
  // Whether this transaction already checked this request's access. The account
  // lock keeps the answer true until the transaction changes something itself.
  get accessChecked() {
    const transaction = this.context.getStore();
    return (
      !!transaction?.checkedAccess &&
      !transaction.mutated &&
      transaction.checkedAccess.request === currentWorkspaceRequest()
    );
  }
  noteAuditResource(kind: string, id: string, operation: string) {
    const transaction = this.context.getStore();
    if (!transaction) return;
    transaction.mutated = true;
    transaction.resourceCount++;
    if (transaction.resources.length < 100)
      transaction.resources.push({ kind, id, operation });
  }
  // Call sequentially inside the owner's transaction. A rejected admission
  // rolls back both database effects and the transaction's audit projection.
  async savepoint<T>(work: () => Promise<T>): Promise<T> {
    const context = this.context.getStore();
    ensure(context, "A savepoint requires a transaction.");
    const name = `lux_attempt_${randomUUID().replaceAll("-", "")}`;
    const before = {
      mutated: context.mutated,
      count: context.resourceCount,
      length: context.resources.length,
    };
    await this.query(`SAVEPOINT ${name}`);
    try {
      const result = await work();
      await this.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      await this.query(`ROLLBACK TO SAVEPOINT ${name}`);
      await this.query(`RELEASE SAVEPOINT ${name}`);
      context.mutated = before.mutated;
      context.resourceCount = before.count;
      context.resources.splice(before.length);
      throw error;
    }
  }
  knownFindings(runId: string, query: KnownFindingsQuery) {
    return this.transaction(() => readKnownFindings(this, runId, query));
  }
  finalizeFinding(runId: string, verdict: FindingVerdict) {
    return this.transaction(async () => {
      const result = await finalizeFinding(this, runId, verdict);
      if (!("reviewRequired" in result)) {
        await this.reportFinding(result);
      }
      return result;
    });
  }
  private async reportFinding(finding: Records["finding"]) {
    await queueReportedFinding(this, finding);
    if (
      !["confirmed", "suspected"].includes(finding.status) &&
      !finding.regressionOf
    )
      return;
    const run = await this.get("run", finding.runId);
    const agent = await this.get("agent", run.agentId);
    if (
      agent.stopOnFinding &&
      (agent.intervalMinutes || agent.cronExpression)
    ) {
      const stopped = await this.update("agent", agent.id, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
        scheduleDisabledReason: "Stopped after a bug was found.",
      });
      if (!run.scheduled) await queueScheduleCompletion(this, stopped);
    }
  }
  async searchFindingRoots(
    projectId: string,
    input: KnownFindingsQuery & { fingerprint?: string },
  ) {
    const rows = await this.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
       AND data->>'projectId'=$2 AND data->>'status' IN ('confirmed','suspected')
       AND NOT (data ? 'duplicateOf') AND ($6::text IS NULL OR id::text=$6)
       ORDER BY CASE WHEN data->>'fingerprint'=$7 THEN 1 ELSE 0 END DESC,
       CASE WHEN data->>'surface'=$3 THEN 1 ELSE 0 END DESC,
       -- Without words to search for, every rank is zero.
       CASE WHEN numnode(plainto_tsquery('simple', $4))=0 THEN 0 ELSE
       ts_rank_cd(to_tsvector('simple', coalesce(data->>'title','') || ' ' || coalesce(data->>'expected','') || ' ' || coalesce(data->>'actual','')),
         plainto_tsquery('simple', $4)) END DESC, sequence DESC LIMIT 11 OFFSET $5`,
      [
        this.owner,
        projectId,
        input.surface || "",
        input.query || "",
        input.cursor || 0,
        input.findingId || null,
        input.fingerprint || null,
      ],
    );
    return rows.rows.map((row) => row.data as Records["finding"]);
  }
  async findingHistory(projectId: string, rootIds: string[]) {
    if (!rootIds.length) return { findings: [], runs: [] };
    const findings = (
      await this.query(
        // Asking for the project here would make Postgres read all of it.
        `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
       AND (id=ANY($2::uuid[]) OR data->>'duplicateOf'=ANY($2::text[])) ORDER BY sequence DESC`,
        [this.owner, rootIds],
      )
    ).rows
      .map((row) => row.data as Records["finding"])
      .filter((finding) => finding.projectId === projectId);
    const runs = (
      await this.query(
        // Many runs can find the same bug, and a saved run also holds its task
        // and report. Unpack each run once and return a HistoryRun.
        `SELECT jsonb_strip_nulls(jsonb_build_object(
         'id',run->'id','createdAt',run->'createdAt','updatedAt',run->'updatedAt','state',run->'state',
         'uncertainWrite',run->'uncertainWrite','fixResult',run->'fixResult',
         'fixCheck',CASE WHEN checked IS NOT NULL THEN jsonb_build_object('findingId',checked) END,
         'snapshot',jsonb_build_object('agent',jsonb_build_object('role',run#>'{snapshot,agent,role}')))) AS data
       FROM (SELECT data||'{}'::jsonb AS run,sequence,
           COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId') AS checked
         FROM lux_records WHERE owner=$1 AND kind='run'
         AND (id=ANY($2::uuid[]) OR COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')=ANY($3::text[])) OFFSET 0) saved
       ORDER BY sequence DESC`,
        [this.owner, findings.map((f) => f.runId), findings.map((f) => f.id)],
      )
    ).rows.map((row) => row.data as HistoryRun);
    return { findings, runs };
  }
  // Rows that belong to a project ($2), in the order the statement gives. Asks
  // for them and for the project at once: a missing project is refused, and an
  // existing one isn't read.
  async projectRows<Row>(
    projectId: string,
    sql: string,
    values: unknown[] = [],
  ): Promise<Row[]> {
    ensure(validId(projectId), "project not found.", 404);
    const { rows } = await this.query(
      `SELECT (SELECT COALESCE(json_agg(item),'[]') FROM (${sql}) item) AS items
       FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2::uuid`,
      [this.owner, projectId, ...values],
    );
    ensure(rows[0], "project not found.", 404);
    return rows[0].items as Row[];
  }
  // An agent also holds its task, so read only the project's agents where the
  // others don't matter.
  projectAgents(projectId: string) {
    return this.agentsWhere("data->>'projectId'=$2", projectId);
  }
  agentsOfProjects(projectIds: string[]) {
    return this.agentsWhere("data->>'projectId'=ANY($2::text[])", projectIds);
  }
  regressionAgents(findingId?: string) {
    return this.agentsWhere(
      `(data->>'regression' IS NOT NULL OR data->>'nativeRegression' IS NOT NULL)
       AND ($2::text IS NULL OR $2 IN (data#>>'{regression,findingId}',data#>>'{nativeRegression,findingId}'))`,
      findingId,
    );
  }
  private async agentsWhere(condition: string, value?: string | string[]) {
    const { rows } = await this.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='agent'
       AND ${condition} ORDER BY sequence DESC`,
      [this.owner, value ?? null],
    );
    return (rows as { data: Records["agent"] }[]).map(({ data }) =>
      data.model ? { ...data, model: currentModel(data.model) } : data,
    );
  }
  async list<K extends keyof Records>(kind: K): Promise<Records[K][]> {
    const result = await this.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 ORDER BY sequence DESC",
      [this.owner, kind],
    );
    return result.rows.map(({ data }) => {
      if (kind === "agent" && data.model) data.model = currentModel(data.model);
      return data as Records[K];
    });
  }
  async get<K extends keyof Records>(kind: K, id: string): Promise<Records[K]> {
    const saved: Records[keyof Records] = await this.stored(kind, id);
    return this.hydrate(saved) as Promise<Records[K]>;
  }
  // The saved row without its storage object. Evidence rows hold a summary
  // and the stored object's key and hash; expired evidence is refused.
  async stored<K extends keyof Records>(
    kind: K,
    id: string,
  ): Promise<Records[K] & { blob?: { key: string; hash: string } }> {
    ensure(validId(id), `${kind} not found.`, 404);
    const result = await this.query(
      kind === "evidence"
        ? `SELECT e.data,(${expiredRun}) AS expired FROM lux_records e
           LEFT JOIN lux_records r ON r.owner=e.owner AND r.kind='run'
             AND r.id=(e.data->>'runId')::uuid
           LEFT JOIN lux_evidence_retention p ON p.owner=e.owner
           WHERE e.owner=$1 AND e.kind=$2 AND e.id=$3`
        : "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
      [this.owner, kind, id],
    );
    ensure(result.rows[0], `${kind} not found.`, 404);
    if (kind === "evidence")
      ensure(
        !result.rows[0].expired,
        "Evidence has expired. Finding summaries remain saved.",
        410,
      );
    const { data } = result.rows[0];
    if (kind === "agent" && data.model) data.model = currentModel(data.model);
    return data;
  }
  async listRuns<K extends keyof Run = keyof Run>(
    selection: RunSelection,
    fields?: readonly K[],
  ): Promise<Pick<Run, K>[]> {
    const result = await this.query(
      `SELECT ${
        fields
          ? "(SELECT jsonb_object_agg(key,value) FROM jsonb_each(data) WHERE key=ANY($5))"
          : "data"
      } AS data FROM lux_records WHERE owner=$1 AND kind='run'
       AND ($2::text IS NULL OR data->>'agentId'=$2)
       AND ($3::text IS NULL OR data#>>'{snapshot,project,id}'=$3)
       AND (NOT $4::boolean OR (data ? 'repair' AND jsonb_typeof(data->'repair')='object'))
       ORDER BY sequence DESC`,
      [
        this.owner,
        selection.agentId ?? null,
        selection.projectId ?? null,
        !!selection.repairOnly,
        ...(fields ? [fields] : []),
      ],
    );
    return result.rows.map((row) => row.data as Pick<Run, K>);
  }
  // Checks that an insert may proceed. Returns the saved record when this trace
  // step was already saved.
  private async insertable<K extends keyof Records>(
    kind: K,
    data: Omit<Records[K], keyof RecordBase>,
  ): Promise<Records[K] | undefined> {
    if ("runId" in data) await requireRunDataWritable(this, String(data.runId));
    if (kind === "evidence" && "trace" in data && data.trace) {
      const trace = traceStepSchema.parse(data.trace);
      ensure(
        "runId" in data &&
          trace.traceId === String(data.runId).replaceAll("-", ""),
        "Trace is outside this run.",
        403,
      );
      const existing = await this.query(
        "SELECT data FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'source'=$3",
        [this.owner, data.runId, trace.source],
      );
      if (existing.rows[0]) return existing.rows[0].data as Records[K];
    }
    if ("runId" in data) await this.get("run", String(data.runId));
    if ("projectId" in data) await this.get("project", String(data.projectId));
    return undefined;
  }
  // Uploads evidence before a transaction takes the account lock, so slow
  // storage never holds the lock or a pooled connection. Rejected and repeated
  // inserts upload nothing. Run the insert through withStagedEvidence so an
  // upload that the locked insert rejects or replaces is deleted again.
  async stageEvidence(
    data: Omit<Records["evidence"], keyof RecordBase>,
  ): Promise<StagedEvidence | undefined> {
    if (this.context.getStore()) return undefined;
    if (await this.insertable("evidence", data)) return undefined;
    const privacy = await dataPrivacy(this);
    const row: Records["evidence"] = {
      ...data,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    const evidence = await retainedEvidence(this, row, privacy);
    return {
      input: JSON.stringify(data),
      privacy: JSON.stringify(privacy),
      row,
      saved: {
        ...evidenceSummary(evidence),
        blob: await putEvidence(this.owner, evidence),
      },
    };
  }
  // Runs a transaction that may save a staged upload. When it saves no record
  // for the object (a race lost to the screenshot budget, a repeated trace
  // step, changed retention settings, or a rejection before the insert), the
  // object is deleted instead of waiting for the run's retention sweep. An
  // object whose insert ran is kept even if the transaction then failed: a
  // failed COMMIT may still have saved the record.
  async withStagedEvidence<T>(
    staged: StagedEvidence | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!staged) return work();
    try {
      return await work();
    } finally {
      if (!staged.used) await this.discardStaged(staged);
    }
  }
  // The same for several records, uploaded together.
  async withUploads<T>(
    evidence: Omit<Records["evidence"], keyof RecordBase>[],
    work: (uploads: (StagedEvidence | undefined)[]) => Promise<T>,
  ): Promise<T> {
    const uploads: (StagedEvidence | undefined)[] = [];
    try {
      for (let at = 0; at < evidence.length; at += TRACE_UPLOADS) {
        const results = await Promise.allSettled(
          evidence
            .slice(at, at + TRACE_UPLOADS)
            .map((data) => this.stageEvidence(data)),
        );
        for (const result of results)
          uploads.push(
            result.status === "fulfilled" ? result.value : undefined,
          );
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      }
      return await work(uploads);
    } finally {
      for (const upload of uploads)
        if (upload && !upload.used) await this.discardStaged(upload);
    }
  }
  private discardStaged({ row, saved }: StagedEvidence) {
    return this.discardUploads([
      { runId: row.runId, id: row.id, key: saved.blob.key },
    ]);
  }
  // Every upload belongs to the same run. Storage deletes 1-100 at a time.
  private async discardUploads(
    uploads: { runId: string; id: string; key: string }[],
  ) {
    const runId = uploads[0]?.runId;
    if (!runId) return;
    try {
      const { confirmed } = await deleteEvidenceBatch(this.owner, uploads);
      if (uploads.some(({ id }) => !confirmed.has(id)))
        log.warn("Unused evidence upload was not deleted.", { runId });
    } catch (error) {
      // The run's retention sweep still deletes its whole storage prefix.
      log.warn("Unused evidence upload was not deleted.", { runId, error });
    }
  }
  async insert<K extends keyof Records>(
    kind: K,
    data: Omit<Records[K], keyof RecordBase>,
    staged?: StagedEvidence,
  ): Promise<Records[K]> {
    if (!this.context.getStore()) {
      const upload =
        kind === "evidence"
          ? (staged ??
            (await this.stageEvidence(
              data as Omit<Records["evidence"], keyof RecordBase>,
            )))
          : undefined;
      return this.withStagedEvidence(upload, () =>
        this.transaction(() => this.insert(kind, data, upload)),
      );
    }
    const existing = await this.insertable(kind, data);
    if (existing) return existing;
    // oxlint-disable-next-line typescript/consistent-type-assertions -- TypeScript cannot relate a spread generic record to Records[K].
    let row = {
      ...data,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    } as Records[K];
    let saved: unknown = row;
    if (kind === "evidence") {
      const privacy = await dataPrivacy(this);
      if (
        staged?.input === JSON.stringify(data) &&
        staged.privacy === JSON.stringify(privacy)
      ) {
        row = staged.row as Records[K];
        saved = staged.saved;
        staged.used = true;
      } else {
        // Callers already inside a transaction, or a staged upload made with
        // settings that changed since, upload while holding the lock.
        const evidence = await retainedEvidence(
          this,
          row as Records["evidence"],
          privacy,
        );
        saved = {
          ...evidenceSummary(evidence),
          blob: await putEvidence(this.owner, evidence),
        };
      }
    }
    const inserted = await this.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4) RETURNING data->>'code' AS code",
      [this.owner, kind, row.id, JSON.stringify(saved)],
    );
    if (kind === "agent") await saveAutomationGrant(this, row);
    // The database numbers findings as it saves them.
    if (kind === "finding")
      row = { ...row, code: inserted.rows[0]?.code ?? undefined };
    if (
      kind === "event" &&
      (row as Records["event"]).details?.outcome === "recorded"
    )
      await queueDiscordRunThread(
        this,
        await this.get("run", (row as Records["event"]).runId),
      );
    if (kind === "run") {
      await recordRunAttribution(
        this,
        row as Records["run"],
        process.env.LUX_BUILD_SOURCE_SHA || process.env.VERCEL_GIT_COMMIT_SHA,
      );
      await queueDiscordRunThread(this, row as Records["run"], true);
      await queueSlackRunThread(this, row as Records["run"], true);
    }
    if (
      kind === "finding" &&
      ["suspected", "duplicate"].includes((row as Records["finding"]).status)
    ) {
      const finding = row as Records["finding"];
      await bumpFindingRevision(this, finding.projectId);
      await this.reportFinding(finding);
    }
    this.noteAuditResource(kind, row.id, "create");
    return row;
  }
  async recordPublication(run: Run, githubId?: number) {
    await recordPublication(this, run, githubId);
  }
  async shouldRedactTraceEmails() {
    return (await dataPrivacy(this)).redactEmails;
  }
  // Trace steps arrive in bursts. Uploading them together and saving their
  // records in one statement keeps a busy run's history inside one check.
  async insertTraces(
    runId: string,
    steps: Omit<Records["evidence"], keyof RecordBase>[],
  ): Promise<string[]> {
    const ids = new Map<string, string>();
    const sources = steps.map((step) => {
      const trace = traceStepSchema.parse(step.trace);
      ensure(
        step.runId === runId && trace.traceId === runId.replaceAll("-", ""),
        "Trace is outside this run.",
        403,
      );
      return trace.source;
    });
    const unsaved = async <T>(rows: T[], source: (row: T) => string) => {
      await requireRunDataWritable(this, runId);
      await this.get("run", runId);
      const saved = new Set(
        (
          await this.query(
            "SELECT id::text,data->'trace'->>'source' AS source FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'source'=ANY($3::text[])",
            [this.owner, runId, sources],
          )
        ).rows.map((row) => {
          ids.set(row.source, row.id);
          return row.source as string;
        }),
      );
      return rows.filter((row) => {
        if (saved.has(source(row))) return false;
        saved.add(source(row));
        return true;
      });
    };
    const pending = await unsaved(steps, (step) => step.trace!.source);
    const saved = () => sources.map((source) => ids.get(source)!);
    if (!pending.length) return saved();
    const privacy = await dataPrivacy(this);
    const uploads: {
      row: Records["evidence"];
      saved: StagedEvidence["saved"];
    }[] = [];
    const used = new Set<string>();
    try {
      for (let at = 0; at < pending.length; at += TRACE_UPLOADS) {
        const results = await Promise.allSettled(
          pending.slice(at, at + TRACE_UPLOADS).map(async (step) => {
            const row: Records["evidence"] = {
              ...step,
              id: randomUUID(),
              createdAt: new Date().toISOString(),
            };
            const evidence = await retainedEvidence(this, row, privacy);
            const blob = await putEvidence(this.owner, evidence);
            return { row, saved: { ...evidenceSummary(evidence), blob } };
          }),
        );
        for (const result of results)
          if (result.status === "fulfilled") uploads.push(result.value);
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      }
      const current = await this.transaction(async () => {
        if (JSON.stringify(await dataPrivacy(this)) !== JSON.stringify(privacy))
          return false;
        const rows = await unsaved(uploads, ({ row }) => row.trace!.source);
        if (!rows.length) return true;
        // A failed COMMIT may still have saved the records, so keep their
        // objects from here on.
        for (const { row } of rows) used.add(row.id);
        await this.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           SELECT $1,'evidence',(item->>'id')::uuid,item
           FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS steps(item,position)
           ORDER BY position`,
          [this.owner, JSON.stringify(rows.map(({ saved }) => saved))],
        );
        for (const { row } of rows) {
          ids.set(row.trace!.source, row.id);
          this.noteAuditResource("evidence", row.id, "create");
        }
        return true;
      });
      // Data settings changed during the upload. Prepare the steps again.
      if (!current) return await this.insertTraces(runId, steps);
      return saved();
    } finally {
      await this.discardUploads(
        uploads
          .filter(({ row }) => !used.has(row.id))
          .map(({ row, saved }) => ({
            runId,
            id: row.id,
            key: saved.blob.key,
          })),
      );
    }
  }
  async update<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
  ): Promise<Records[K]> {
    if (kind === "run" && "state" in changes) {
      const attributes: TelemetryAttributes = {
        runId: id,
        state: String(changes.state),
      };
      return withLogContext({ owner: this.owner }, () =>
        observe("run.state", attributes, async () => {
          const updated = await this.updateRecord(kind, id, changes);
          attributes.outcome = runOutcome(updated as Run);
          return updated;
        }),
      );
    }
    return this.updateRecord(kind, id, changes);
  }
  private async updateRecord<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
  ): Promise<Records[K]> {
    if (!this.context.getStore())
      return this.transaction(() => this.updateRecord(kind, id, changes));
    if (kind === "run") await requireRunDataWritable(this, id);
    else if (!["project", "agent"].includes(kind))
      await requireRunDataWritable(this, { kind, id });
    ensure(
      !["evidence", "event"].includes(kind),
      "Evidence and activity are immutable.",
    );
    ensure(
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        id,
      ),
      `${kind} not found.`,
      404,
    );
    const current =
      kind === "run" && "state" in changes
        ? await this.get("run", id)
        : undefined;
    if (current) {
      const patch: Partial<Run> = { ...changes };
      if (!canTransitionRun(current, patch.state!, patch.continuation)) {
        delete patch.state;
        delete patch.completedAt;
      }
      changes = patch as typeof changes;
    }
    const clean: Record<string, unknown> = { ...changes };
    if (kind === "run" && "state" in changes) {
      if (["stopping", "cleaning"].includes(String(changes.state)))
        clean.stoppingAt = current?.stoppingAt || new Date().toISOString();
      if (changes.state === "queued" && "continuation" in changes) {
        clean.stoppingAt = null;
        clean.nativeLastReconciledAt = null;
        clean.nativeReconciliationFailures = 0;
      }
      clean.completedAt =
        terminalRun(String(changes.state)) ||
        (changes.state === "blocked" &&
          !!(clean.completedAt || current?.completedAt))
          ? current?.completedAt || new Date().toISOString()
          : null;
    }
    delete clean.id;
    delete clean.createdAt;
    delete clean.runId;
    delete clean.code;
    for (const key of Object.keys(clean))
      if (clean[key] === undefined) clean[key] = null;
    const keys = Object.keys(clean);
    const bookkeeping =
      kind === "run"
        ? runBookkeeping
        : kind === "finding"
          ? findingBookkeeping
          : undefined;
    const bookkeepingOnly =
      !!bookkeeping &&
      keys.length > 0 &&
      keys.every((key) => bookkeeping.has(key));
    const result = await this.query(
      `UPDATE lux_records SET data=jsonb_strip_nulls(data || $4::jsonb || CASE WHEN $5::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('updatedAt', $5::text) END) WHERE owner=$1 AND kind=$2 AND id=$3 RETURNING data`,
      [
        this.owner,
        kind,
        id,
        JSON.stringify(clean),
        bookkeepingOnly ? null : new Date().toISOString(),
      ],
    );
    ensure(result.rows[0], `${kind} not found.`, 404);
    const updated = result.rows[0].data as Records[K];
    if (kind === "agent") {
      const agent = updated as Records["agent"];
      if (agent.model) agent.model = currentModel(agent.model);
    }
    if (kind === "run" && keys.some((key) => financialRunFields.has(key)))
      await recordRunAttribution(this, updated as Records["run"]);
    this.noteAuditResource(kind, id, "update");
    if (kind === "run" && ("state" in changes || "fixResult" in changes)) {
      const run = updated as Records["run"];
      if ("state" in changes) {
        await queueDiscordRunThread(this, run);
        await queueSlackRunThread(this, run);
      }
      if (
        "state" in changes &&
        ["completed", "stopped", "failed", "blocked"].includes(run.state)
      )
        await queueRunNotifications(this, run);
      if (
        (run.fixCheck || run.nativeCheck) &&
        run.fixResult &&
        "state" in changes &&
        changes.state === "completed" &&
        !run.uncertainWrite
      ) {
        await bumpFindingRevision(this, run.snapshot.project.id);
        await queueNotReproduced(this, run);
      }
    }
    return updated;
  }
  async orderAgents(ids: string[]): Promise<void> {
    const { rows } = await this.query(
      `UPDATE lux_records AS agent
       SET data=jsonb_strip_nulls(agent.data || jsonb_build_object('listOrder',place.number,'updatedAt',$3::text))
       FROM unnest($2::uuid[]) WITH ORDINALITY AS place(id,number)
       WHERE agent.owner=$1 AND agent.kind='agent' AND agent.id=place.id
         AND agent.data->'listOrder' IS DISTINCT FROM to_jsonb(place.number)
       RETURNING agent.id::text`,
      [this.owner, ids, new Date().toISOString()],
    );
    const changed = new Set(rows.map((row) => row.id as string));
    for (const id of ids)
      if (changed.has(id)) this.noteAuditResource("agent", id, "update");
  }
  async forRun<
    K extends "event" | "evidence" | "finding" | "coverage" | "resource",
  >(
    kind: K,
    runId: string,
    hydrate = true,
    only: RunRecordSelection = {},
  ): Promise<Records[K][]> {
    const values: unknown[] = [this.owner, kind, runId];
    const matching = [
      only.ids &&
        ` AND related.id=ANY($${values.push(only.ids.filter(validId))}::uuid[])`,
      only.source !== undefined &&
        ` AND related.data ? 'trace' AND related.data->'trace'->>'source'=$${values.push(only.source)}`,
      only.trace === false &&
        " AND related.data->>'kind' IS DISTINCT FROM 'trace'",
      only.evidence &&
        ` AND related.data->>'kind'=$${values.push(only.evidence)}`,
    ]
      .filter(Boolean)
      .join("");
    ensure(validId(runId), "run not found.", 404);
    // The run is one row, so Postgres works out its expiry once, not once for
    // each piece of evidence.
    const expired =
      kind === "evidence"
        ? `,(SELECT (${expiredRun}) FROM lux_records r
             LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
             WHERE r.owner=$1 AND r.kind='run' AND r.id=$3::uuid) AS expired`
        : "";
    const result = await this.query(
      `SELECT related.data${expired} FROM lux_records AS run
       LEFT JOIN lux_records AS related ON related.owner=run.owner
         AND related.kind=$2 AND related.data->>'runId'=$3${matching}
       WHERE run.owner=$1 AND run.kind='run' AND run.id=$3::uuid
       ORDER BY related.sequence`,
      values,
    );
    ensure(result.rows.length, "run not found.", 404);
    if (result.rows[0].expired) return [];
    const rows = result.rows.filter((r) => r.data !== null);
    if (!hydrate) return rows.map((r) => r.data as Records[K]);
    const records: Records[K][] = [];
    for (let offset = 0; offset < rows.length; offset += 8) {
      const batch = await Promise.all(
        rows.slice(offset, offset + 8).map((r) => this.hydrate(r.data)),
      );
      records.push(...(batch as Records[K][]));
    }
    return records;
  }
  async screenshotBytes(runId: string): Promise<number> {
    ensure(validId(runId), "run not found.", 404);
    const result = await this.query(
      `SELECT coalesce(sum(coalesce((e.data->'observation'->>'screenshotBytes')::bigint, $3))
         FILTER (WHERE e.data->'observation'->>'hasScreenshot'='true'
         OR jsonb_typeof(e.data->'observation'->'screenshot')='object'), 0)::bigint AS count
       FROM lux_records AS run
       LEFT JOIN lux_records AS e ON e.owner=run.owner AND e.kind='evidence'
         AND e.data->>'runId'=$2
       WHERE run.owner=$1 AND run.kind='run' AND run.id=$2::uuid
       GROUP BY run.id`,
      [this.owner, runId, LEGACY_SCREENSHOT_BYTES],
    );
    ensure(result.rows[0], "run not found.", 404);
    return Number(result.rows[0].count);
  }
  event(runId: string, message: string) {
    return this.insert("event", { runId, message });
  }
  async active() {
    const result = await this.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'state'=ANY($2::text[]) ORDER BY sequence DESC",
      [this.owner, ACTIVE],
    );
    return result.rows
      .map((r) => r.data as Records["run"])
      .filter((run) => !runFinished(run));
  }
  async call(runId: string, phase: string, callId: string) {
    const result = await this.query(
      "SELECT state,result FROM lux_calls WHERE owner=$1 AND run_id=$2 AND phase=$3 AND call_id=$4",
      [this.owner, runId, phase, callId],
    );
    return result.rows[0] as
      | { state: string; result: string | null }
      | undefined;
  }
  async beginCall(runId: string, phase: string, callId: string) {
    await this.query(
      "INSERT INTO lux_calls VALUES($1,$2,$3,$4,'started',NULL)",
      [this.owner, runId, phase, callId],
    );
  }
  async traceCursor(runId: string, sessionId: string): Promise<TraceCursor> {
    await this.get("run", runId);
    const row = (
      await this.query(
        `SELECT
      (SELECT data->'trace'->>'itemId' FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'sessionId'=$3 AND data->'trace' ? 'itemId' ORDER BY sequence DESC LIMIT 1) AS "itemAfter",
      (SELECT data->'trace'->>'turnId' FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'sessionId'=$3 AND data->'trace'->>'type'='turn' AND data->'trace'->>'status' IN ('completed','failed','cancelled') ORDER BY sequence DESC LIMIT 1) AS "turnAfter",
      (SELECT data->'trace'->>'status' FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'sessionId'=$3 AND data->'trace'->>'type'='session' ORDER BY sequence DESC LIMIT 1) AS "sessionStatus",
      (SELECT data->'trace' FROM lux_records WHERE owner=$1 AND kind='evidence' AND data ? 'trace' AND data->>'runId'=$2 AND data->'trace'->>'sessionId'=$3 AND data->'trace'->>'type'='turn' ORDER BY sequence DESC LIMIT 1) AS turn`,
        [this.owner, runId, sessionId],
      )
    ).rows[0];
    return {
      itemAfter: row.itemAfter || undefined,
      turnAfter: row.turnAfter || undefined,
      sessionStatus: row.sessionStatus || undefined,
      turnId: row.turn?.turnId,
      turnStatus: row.turn?.status,
    };
  }
  async rememberTraceSecrets(runId: string, secrets: string[]) {
    const rows = [...new Set(secrets)].map((secret) => {
      const hash = digest(secret);
      return {
        hash,
        value: seal(secret, `${this.owner}:trace:${runId}:${hash}`),
      };
    });
    if (!rows.length) return;
    await this.query(
      `INSERT INTO lux_trace_secrets(owner,run_id,hash,value)
       SELECT $1,$2,hash,value FROM jsonb_to_recordset($3::jsonb) AS secrets(hash text,value text)
       ON CONFLICT DO NOTHING`,
      [this.owner, runId, JSON.stringify(rows)],
    );
  }
  async finishCall(
    runId: string,
    phase: string,
    callId: string,
    result: unknown,
    secrets: string[] = [],
  ): Promise<void> {
    if (!this.context.getStore())
      return this.transaction(() =>
        this.finishCall(runId, phase, callId, result, secrets),
      );
    ensure(
      (await this.call(runId, phase, callId))?.state === "started",
      "Tool call is not awaiting a result.",
      409,
    );
    await this.rememberTraceSecrets(runId, secrets);
    await this.query(
      "UPDATE lux_calls SET state='done',result=$5 WHERE owner=$1 AND run_id=$2 AND phase=$3 AND call_id=$4",
      [this.owner, runId, phase, callId, JSON.stringify(result)],
    );
  }
  async claim(_owner: string): Promise<boolean> {
    throw new Error("Hosted workers require a run-scoped connection.");
  }
  async release(_owner: string) {}
  async close() {}
  async hydrate<T extends Records[keyof Records]>(record: T): Promise<T> {
    const data: Records[keyof Records] & {
      blob?: { key: string; hash: string };
    } = record;
    if (data.blob && "runId" in data) {
      const evidence = await readEvidence(
        this.owner,
        data.runId,
        data.id,
        data.blob.key,
        data.blob.hash,
      );
      if (evidence.trace?.parts) {
        let body = evidence.observation.body || "";
        const saved = new Map<string, Records["evidence"]>(
          (
            await this.query(
              "SELECT id,data FROM lux_records WHERE owner=$1 AND kind='evidence' AND id=ANY($2::uuid[])",
              [this.owner, evidence.trace.parts],
            )
          ).rows.map((row) => [row.id, row.data]),
        );
        for (
          let offset = 0;
          offset < evidence.trace.parts.length;
          offset += 8
        ) {
          const parts = await Promise.all(
            evidence.trace.parts.slice(offset, offset + 8).map((id) => {
              const part = saved.get(id);
              ensure(part, "evidence not found.", 404);
              return this.hydrate(part);
            }),
          );
          for (const part of parts) {
            ensure(
              part.runId === evidence.runId &&
                part.trace?.fragmentOf === evidence.trace.spanId &&
                !part.trace.parts,
              "Invalid trace content reference.",
              500,
            );
            body += part.observation.body || "";
          }
        }
        ensure(
          createHash("sha256").update(body).digest("hex") ===
            evidence.trace.payloadHash,
          "Trace content integrity check failed.",
          500,
        );
        evidence.observation.body = body;
      }
      return evidence as T;
    }
    return record;
  }
  async reserveAction(runId: string, cleanup: boolean) {
    if (cleanup) {
      const { state, deadline } = await this.get("run", runId);
      ensure(state === "cleaning", "Run is not cleaning.");
      return { state, deadline };
    }
    const result = await this.query(
      `UPDATE lux_records SET data=jsonb_set(data,'{actions}',to_jsonb((data->>'actions')::int+1)) WHERE owner=$1 AND kind='run' AND id=$2 AND data->>'state' IN ('running','verifying') AND (data->>'deadline')::bigint>$3 RETURNING data->>'state' AS state,(data->>'deadline')::float8 AS deadline`,
      [this.owner, runId, Date.now()],
    );
    ensure(result.rowCount === 1, "Run limit reached or run is paused.");
    return result.rows[0] as RunCheck;
  }
}
