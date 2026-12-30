import { base64Bytes, LEGACY_SCREENSHOT_BYTES } from "./screenshot-budget.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { readKnownFindings, finalizeFinding } from "./finding-history.ts";
import type { KnownFindingsQuery, FindingVerdict } from "./finding-history.ts";
// Single-operator local runs and isolated workflow checks share this store.
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { ACTIVE, ensure, evidenceSummary } from "./domain.ts";
import type { Records, RecordBase, Run } from "./domain.ts";
import type {
  RunRecordSelection,
  TraceCursor,
  RunSelection,
} from "./storage.ts";
import { canTransitionRun, runFinished } from "./run-transitions.ts";

type TransactionScope = { state: "active" | "finished" };

function openDatabaseFile(path: string) {
  try {
    return openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    return openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    ensure(
      (error as NodeJS.ErrnoException).code !== "ELOOP",
      "lux.sqlite cannot be a symbolic link.",
    );
    throw error;
  }
}

export class Store {
  private database: DatabaseSync;
  private transactionQueue = Promise.resolve();
  private transactionContext = new AsyncLocalStorage<TransactionScope>();
  private activeTransaction?: TransactionScope;
  get db(): DatabaseSync {
    this.requireTransactionAccess();
    return this.database;
  }
  private requireTransactionAccess() {
    const scope = this.transactionContext.getStore();
    ensure(
      !scope || scope.state === "active",
      "Local database transaction has finished.",
      503,
    );
    ensure(
      !this.activeTransaction || scope === this.activeTransaction,
      "Local database is busy. Retry after the current operation finishes.",
      503,
    );
  }
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    ensure(
      process.platform === "win32" || !(statSync(directory).mode & 0o022),
      "Other users can write to the run folder. Run chmod go-w <folder> and try again.",
    );
    const path = join(directory, "lux.sqlite");
    const file = openDatabaseFile(path);
    try {
      ensure(
        fstatSync(file).isFile(),
        "The local database must be a regular file.",
      );
      fchmodSync(file, 0o600);
    } finally {
      closeSync(file);
    }
    this.database = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)));
      CREATE INDEX IF NOT EXISTS record_kind ON records(kind);
      CREATE INDEX IF NOT EXISTS record_run ON records(kind,json_extract(data,'$.runId'));
      CREATE TABLE IF NOT EXISTS calls (run_id TEXT, phase TEXT, call_id TEXT, state TEXT NOT NULL, result TEXT, PRIMARY KEY(run_id,phase,call_id));
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, expires INTEGER NOT NULL);`);
  }
  knownFindings(runId: string, query: KnownFindingsQuery) {
    return this.transaction(() => readKnownFindings(this, runId, query));
  }
  finalizeFinding(runId: string, verdict: FindingVerdict) {
    return this.transaction(() => finalizeFinding(this, runId, verdict));
  }
  searchFindingRoots(
    projectId: string,
    input: KnownFindingsQuery & { fingerprint?: string },
  ) {
    const words = (input.query || "")
      .toLowerCase()
      .split(/\W+/)
      .filter(Boolean);
    const rank = (f: Records["finding"]) =>
      (f.fingerprint === input.fingerprint ? 20000 : 0) +
      (f.surface === input.surface ? 10000 : 0) +
      words.filter((w) =>
        `${f.title} ${f.expected} ${f.actual}`.toLowerCase().includes(w),
      ).length;
    return this.list("finding")
      .filter(
        (f) =>
          f.projectId === projectId &&
          ["confirmed", "suspected"].includes(f.status) &&
          !f.duplicateOf &&
          (!input.findingId || f.id === input.findingId),
      )
      .sort((a, b) => rank(b) - rank(a))
      .slice(input.cursor || 0, (input.cursor || 0) + 11);
  }
  findingHistory(projectId: string, rootIds: string[]) {
    const findings = this.list("finding").filter(
      (f) =>
        f.projectId === projectId &&
        (rootIds.includes(f.id) ||
          (!!f.duplicateOf && rootIds.includes(f.duplicateOf))),
    );
    const runIds = new Set(findings.map((f) => f.runId));
    const ids = new Set(findings.map((f) => f.id));
    return {
      findings,
      runs: this.list("run").filter(
        (r) =>
          runIds.has(r.id) ||
          (!!(r.nativeCheck || r.fixCheck) &&
            ids.has((r.nativeCheck || r.fixCheck)!.findingId)),
      ),
    };
  }
  list<K extends keyof Records>(kind: K): Records[K][] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid DESC")
      .all(kind)
      .map((r) => JSON.parse(String(r.data)) as Records[K]);
  }
  regressionAgents(findingId?: string): Records["agent"][] {
    return this.list("agent").filter((agent) =>
      [agent.regression, agent.nativeRegression].some(
        (saved) => saved && (!findingId || saved.findingId === findingId),
      ),
    );
  }
  listRuns(selection: RunSelection): Run[] {
    return this.db
      .prepare(`SELECT data FROM records WHERE kind='run'
      AND (? IS NULL OR json_extract(data,'$.agentId')=?)
      AND (? IS NULL OR json_extract(data,'$.snapshot.project.id')=?)
      AND (NOT ? OR json_type(data,'$.repair')='object')
      ORDER BY rowid DESC`)
      .all(
        selection.agentId ?? null,
        selection.agentId ?? null,
        selection.projectId ?? null,
        selection.projectId ?? null,
        selection.repairOnly ? 1 : 0,
      )
      .map((row) => JSON.parse(String(row.data)) as Run);
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] {
    const row = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, id);
    ensure(row, `${kind} not found.`, 404);
    const record = JSON.parse(String(row.data)) as Records[K];
    if (kind === "evidence") {
      const evidence = record as Records["evidence"];
      if (evidence.trace?.parts) {
        for (const id of evidence.trace.parts) {
          const part = this.get("evidence", id);
          ensure(
            part.runId === evidence.runId &&
              part.trace?.fragmentOf === evidence.trace.spanId &&
              !part.trace.parts,
            "Invalid trace content reference.",
          );
          evidence.observation.body =
            (evidence.observation.body || "") + (part.observation.body || "");
        }
        ensure(
          createHash("sha256")
            .update(evidence.observation.body || "")
            .digest("hex") === evidence.trace.payloadHash,
          "Trace content integrity check failed.",
        );
      }
    }
    return record;
  }
  shouldRedactTraceEmails() {
    return false;
  }
  insertTraces(
    _runId: string,
    steps: Omit<Records["evidence"], keyof RecordBase>[],
  ) {
    return steps.map((step) => this.insert("evidence", step).id);
  }
  insert<K extends keyof Records>(
    kind: K,
    data: Omit<Records[K], keyof RecordBase>,
  ): Records[K] {
    if (kind === "evidence" && "trace" in data && data.trace) {
      // SAFETY: generic K is "evidence" here; narrows untyped insert data to its concrete shape
      const evidence = data as unknown as Omit<
        Records["evidence"],
        keyof RecordBase
      >;
      const existing = this.db
        .prepare(
          "SELECT id FROM records WHERE kind='evidence' AND json_extract(data,'$.runId')=? AND json_extract(data,'$.trace.source')=? ORDER BY rowid LIMIT 1",
        )
        .get(evidence.runId, evidence.trace!.source);
      if (existing) return this.get(kind, String(existing.id));
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- TypeScript cannot relate a spread generic record to Records[K].
    const row = {
      ...data,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    } as Records[K];
    this.db
      .prepare("INSERT INTO records VALUES (?,?,?)")
      .run(kind, row.id, JSON.stringify(row));
    if (
      kind === "finding" &&
      ["suspected", "duplicate"].includes((row as Records["finding"]).status)
    ) {
      const project = this.get(
        "project",
        (row as Records["finding"]).projectId,
      );
      this.update("project", project.id, {
        findingRevision: (project.findingRevision || 0) + 1,
      });
    }
    return row;
  }
  private withRunWrite<T>(write: () => T): T {
    // Check ownership before reusing the caller's BEGIN IMMEDIATE. Otherwise
    // take the write lock before reading a run that another process can stop.
    const db = this.db;
    if (this.activeTransaction) return write();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  orderAgents(ids: string[]) {
    for (const [index, id] of ids.entries())
      if (this.get("agent", id).listOrder !== index + 1)
        this.update("agent", id, { listOrder: index + 1 });
  }
  update<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
  ): Records[K] {
    const write = () => this.applyUpdate(kind, id, changes, this.get(kind, id));
    return kind === "run" ? this.withRunWrite(write) : write();
  }
  private applyUpdate<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
    current: Records[K],
  ): Records[K] {
    if (kind === "run" && "state" in changes) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- `kind === "run"` does not narrow the generic K.
      const patch = { ...changes } as Partial<Run>;
      if (!canTransitionRun(current as Run, patch.state!, patch.continuation)) {
        delete patch.state;
        delete patch.completedAt;
      }
      changes = patch as typeof changes;
    }
    const row = {
      ...current,
      ...changes,
      id,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare("UPDATE records SET data=? WHERE id=? AND kind=?")
      .run(JSON.stringify(row), id, kind);
    if (kind === "run" && ("state" in changes || "fixResult" in changes)) {
      const run = row as Records["run"];
      if (
        run.fixCheck &&
        run.fixResult &&
        "state" in changes &&
        changes.state === "completed" &&
        !run.uncertainWrite
      ) {
        const project = this.get("project", run.snapshot.project.id);
        this.update("project", project.id, {
          findingRevision: (project.findingRevision || 0) + 1,
        });
      }
    }
    return row;
  }
  remove<K extends keyof Records>(kind: K, id: string) {
    this.get(kind, id);
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id);
  }
  forRun<K extends "event" | "evidence" | "finding" | "coverage" | "resource">(
    kind: K,
    runId: string,
    hydrate = true,
    only: RunRecordSelection = {},
  ): Records[K][] {
    const { ids, source, trace } = only;
    return this.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND json_extract(data,'$.runId')=?${ids ? " AND id IN (SELECT value FROM json_each(?))" : ""}${source === undefined ? "" : " AND json_extract(data,'$.trace.source')=?"}${trace === false ? " AND json_extract(data,'$.kind') IS NOT 'trace'" : ""} ORDER BY rowid`,
      )
      .all(
        kind,
        runId,
        ...(ids ? [JSON.stringify(ids)] : []),
        ...(source === undefined ? [] : [source]),
      )
      .map((row) => {
        const data = JSON.parse(String(row.data)) as Records[K];
        if (
          kind === "evidence" &&
          hydrate &&
          (data as Records["evidence"]).trace?.parts
        )
          return this.get(kind, data.id);
        return kind === "evidence" && !hydrate
          ? (evidenceSummary(data as Records["evidence"]) as Records[K])
          : data;
      });
  }
  hydrate<T extends Records[keyof Records]>(record: T): T {
    return "observation" in record
      ? (this.get("evidence", record.id) as T)
      : record;
  }
  screenshotBytes(runId: string): number {
    const rows = this.db
      .prepare(
        `SELECT json_extract(data,'$.observation.screenshot.data') AS data,
           json_extract(data,'$.observation.screenshotBytes') AS bytes
         FROM records WHERE kind='evidence'
         AND json_extract(data,'$.runId')=?
         AND (json_extract(data,'$.observation.hasScreenshot')=1
           OR json_type(data,'$.observation.screenshot')='object')`,
      )
      .all(runId) as { data: string | null; bytes: number | null }[];
    return rows.reduce(
      (sum, row) =>
        sum +
        (row.data
          ? base64Bytes(row.data)
          : (row.bytes ?? LEGACY_SCREENSHOT_BYTES)),
      0,
    );
  }
  event(runId: string, message: string) {
    return this.insert("event", { runId, message });
  }
  active() {
    return this.list("run").filter(
      (r) => ACTIVE.includes(r.state) && !runFinished(r),
    );
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const scope = this.transactionContext.getStore();
    if (scope) {
      // A detached async callback may retain its context after COMMIT/ROLLBACK.
      this.requireTransactionAccess();
      return fn();
    }
    const prior = this.transactionQueue;
    let release!: () => void;
    this.transactionQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    const owner: TransactionScope = { state: "active" };
    this.activeTransaction = owner;
    try {
      return await this.transactionContext.run(owner, async () => {
        let began = false;
        try {
          this.db.exec("BEGIN IMMEDIATE");
          began = true;
          const result = await fn();
          this.db.exec("COMMIT");
          return result;
        } catch (error) {
          if (began) this.db.exec("ROLLBACK");
          throw error;
        }
      });
    } finally {
      owner.state = "finished";
      this.activeTransaction = undefined;
      release();
    }
  }
  claim(owner: string): boolean {
    const now = Date.now();
    return (
      this.db
        .prepare(
          `INSERT INTO lease VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires=excluded.expires WHERE lease.expires<? OR lease.owner=?`,
        )
        .run(owner, now + 30000, now, owner).changes > 0
    );
  }
  release(owner: string) {
    this.db.prepare("DELETE FROM lease WHERE owner=?").run(owner);
  }
  call(
    runId: string,
    phase: string,
    callId: string,
  ): { state: string; result: string | null } | undefined {
    return this.db
      .prepare(
        "SELECT state,result FROM calls WHERE run_id=? AND phase=? AND call_id=?",
      )
      .get(runId, phase, callId) as
      | { state: string; result: string | null }
      | undefined;
  }
  beginCall(runId: string, phase: string, callId: string) {
    this.db
      .prepare("INSERT INTO calls VALUES(?,?,?,?,NULL)")
      .run(runId, phase, callId, "started");
  }
  traceCursor(runId: string, sessionId: string): TraceCursor {
    const steps = this.forRun("evidence", runId, false).flatMap((item) =>
      item.trace?.sessionId === sessionId ? [item.trace] : [],
    );
    const turns = steps.filter((step) => step.type === "turn");
    return {
      itemAfter: steps.filter((step) => step.itemId).at(-1)?.itemId,
      turnAfter: turns
        .filter((step) =>
          ["completed", "failed", "cancelled"].includes(step.status),
        )
        .at(-1)?.turnId,
      sessionStatus: steps.filter((step) => step.type === "session").at(-1)
        ?.status,
      turnId: turns.at(-1)?.turnId,
      turnStatus: turns.at(-1)?.status,
    };
  }
  finishCall(runId: string, phase: string, callId: string, result: unknown) {
    this.db
      .prepare(
        "UPDATE calls SET state=?,result=? WHERE run_id=? AND phase=? AND call_id=?",
      )
      .run("done", JSON.stringify(result), runId, phase, callId);
  }
  close() {
    this.db.close();
  }
  reserveAction(runId: string, cleanup: boolean) {
    return this.withRunWrite(() => {
      const run = this.get("run", runId);
      ensure(
        cleanup
          ? run.state === "cleaning"
          : ["running", "verifying"].includes(run.state),
        "Run is not accepting actions.",
      );
      if (!cleanup) {
        ensure(Date.now() < run.deadline, "Run limit reached.");
        this.applyUpdate("run", runId, { actions: run.actions + 1 }, run);
      }
      return { state: run.state, deadline: run.deadline };
    });
  }
}
