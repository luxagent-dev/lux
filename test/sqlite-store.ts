import { readKnownFindings, finalizeFinding } from "../src/finding-history.ts";
import type {
  KnownFindingsQuery,
  FindingVerdict,
} from "../src/finding-history.ts";
import { runLimits } from "../src/run-limits.ts";
// Isolated workflow tests use a disposable SQLite directory.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ACTIVE, ensure, evidenceSummary } from "../src/domain.ts";
import type { Records, RecordBase } from "../src/domain.ts";

export class Store {
  db: DatabaseSync;
  private transactionQueue = Promise.resolve();
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "lux.sqlite"));
    chmodSync(join(directory, "lux.sqlite"), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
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
          f.status === "confirmed" &&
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
          runIds.has(r.id) || (!!r.fixCheck && ids.has(r.fixCheck.findingId)),
      ),
    };
  }
  list<K extends keyof Records>(kind: K): Records[K][] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid DESC")
      .all(kind)
      .map((r) => JSON.parse(String(r.data)) as Records[K]);
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] {
    const row = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, id);
    ensure(row, `${kind} not found.`, 404);
    return JSON.parse(String(row.data)) as Records[K];
  }
  insert<K extends keyof Records>(
    kind: K,
    data: Omit<Records[K], keyof RecordBase>,
  ): Records[K] {
    const row = {
      ...data,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    } as Records[K];
    this.db
      .prepare("INSERT INTO records VALUES (?,?,?)")
      .run(kind, row.id, JSON.stringify(row));
    return row;
  }
  update<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
  ): Records[K] {
    const row = {
      ...this.get(kind, id),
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
  ): Records[K][] {
    return this.db
      .prepare(
        "SELECT data FROM records WHERE kind=? AND json_extract(data,'$.runId')=? ORDER BY rowid",
      )
      .all(kind, runId)
      .map((row) => {
        const data = JSON.parse(String(row.data)) as Records[K];
        return kind === "evidence" && !hydrate
          ? (evidenceSummary(data as Records["evidence"]) as Records[K])
          : data;
      });
  }
  countScreenshots(runId: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS count FROM records WHERE kind='evidence'
         AND json_extract(data,'$.runId')=?
         AND (json_extract(data,'$.observation.hasScreenshot')=1
           OR json_type(data,'$.observation.screenshot')='object')`,
      )
      .get(runId);
    return Number(row!.count);
  }
  event(runId: string, message: string) {
    return this.insert("event", { runId, message });
  }
  active() {
    return this.list("run").filter((r) => ACTIVE.includes(r.state));
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const prior = this.transactionQueue;
    let release!: () => void;
    this.transactionQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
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
      { state: string; result: string | null } | undefined;
  }
  beginCall(runId: string, phase: string, callId: string) {
    this.db
      .prepare("INSERT INTO calls VALUES(?,?,?,?,NULL)")
      .run(runId, phase, callId, "started");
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
    const run = this.get("run", runId);
    ensure(
      cleanup
        ? run.state === "cleaning"
        : ["running", "verifying"].includes(run.state),
      "Run is not accepting actions.",
    );
    if (!cleanup) {
      ensure(
        Date.now() < run.deadline && run.actions < runLimits(run).actionLimit,
        "Run limit reached.",
      );
      this.update("run", runId, { actions: run.actions + 1 });
    }
  }
}
