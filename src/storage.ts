import type {
  KnownFindingsQuery,
  KnownFindings,
  FindingVerdict,
  FinalizedFinding,
  FindingHistory,
} from "./finding-history.ts";
import type { Evidence, Records, RecordBase, Run } from "./domain.ts";

export type Result<T> = T | Promise<T>;
export type TraceCursor = {
  itemAfter?: string;
  turnAfter?: string;
  sessionStatus?: string;
  turnId?: string;
  turnStatus?: string;
};
export type RunSelection = {
  agentId?: string;
  projectId?: string;
  repairOnly?: boolean;
};
export type RunCheck = Pick<Run, "state" | "deadline">;
export type RunRecordSelection = {
  ids?: string[];
  source?: string;
  trace?: false;
  evidence?: Evidence["kind"];
};
// Evidence uploaded before the account lock, with the input and retention
// settings it was made from. An insert uses it only when both still match.
export interface StagedEvidence {
  input: string;
  privacy: string;
  row: Records["evidence"];
  saved: { blob: { key: string; hash: string } };
  // Set when an insert saves the staged object's record.
  used?: boolean;
}
export interface Storage {
  recordPublication?(run: Run, githubId?: number): Promise<void>;
  shouldRedactTraceEmails(): Result<boolean>;
  traceCursor(runId: string, sessionId: string): Result<TraceCursor>;
  knownFindings(
    runId: string,
    query: KnownFindingsQuery,
  ): Promise<KnownFindings>;
  finalizeFinding(
    runId: string,
    verdict: FindingVerdict,
  ): Promise<FinalizedFinding>;
  searchFindingRoots(
    projectId: string,
    query: KnownFindingsQuery & { fingerprint?: string },
  ): Result<Records["finding"][]>;
  findingHistory(projectId: string, rootIds: string[]): Result<FindingHistory>;
  list<K extends keyof Records>(kind: K): Result<Records[K][]>;
  // The agents that repeat a saved bug, newest first. Few agents do, so the
  // others aren't read.
  regressionAgents(findingId?: string): Result<Records["agent"][]>;
  // Name the fields a list needs. A saved run also holds its settings and report.
  listRuns<K extends keyof Run = keyof Run>(
    selection: RunSelection,
    fields?: readonly K[],
  ): Result<Pick<Run, K>[]>;
  get<K extends keyof Records>(kind: K, id: string): Result<Records[K]>;
  insert<K extends keyof Records>(
    kind: K,
    data: Omit<Records[K], keyof RecordBase>,
    upload?: StagedEvidence,
  ): Result<Records[K]>;
  // Uploads evidence before a transaction, so slow storage doesn't hold the
  // account lock. Insert it inside work with the same data.
  withUploads?<T>(
    evidence: Omit<Records["evidence"], keyof RecordBase>[],
    work: (uploads: (StagedEvidence | undefined)[]) => Promise<T>,
  ): Promise<T>;
  // Saves trace steps of one run in the given order. Steps saved before are
  // skipped, and a failure saves none of them. Returns the ID of every step.
  insertTraces(
    runId: string,
    steps: Omit<Records["evidence"], keyof RecordBase>[],
  ): Result<string[]>;
  update<K extends keyof Records>(
    kind: K,
    id: string,
    changes: Partial<Omit<Records[K], keyof RecordBase>>,
  ): Result<Records[K]>;
  // Numbers these agents from 1 in the custom order. Agents that already have
  // their number are not written.
  orderAgents(ids: string[]): Result<void>;
  forRun<K extends "event" | "evidence" | "finding" | "coverage" | "resource">(
    kind: K,
    runId: string,
    hydrate?: boolean,
    // Reads only these records of the run. Most of a run's evidence is trace
    // steps, so leave them out where only what the tools saved matters.
    only?: RunRecordSelection,
  ): Result<Records[K][]>;
  // Adds the full content to a record that forRun returned without it.
  hydrate<T extends Records[keyof Records]>(record: T): Result<T>;
  screenshotBytes(runId: string): Result<number>;
  event(runId: string, message: string): Result<Records["event"]>;
  active(): Result<Run[]>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  claim(owner: string): Result<boolean>;
  release(owner: string): Result<void>;
  call(
    runId: string,
    phase: string,
    callId: string,
  ): Result<{ state: string; result: string | null } | undefined>;
  beginCall(runId: string, phase: string, callId: string): Result<void>;
  finishCall(
    runId: string,
    phase: string,
    callId: string,
    result: unknown,
    secrets?: string[],
  ): Result<void>;
  close(): Result<void>;
  /**
   * Counts one action, or refuses it. Returns the run state it checked. A
   * control plane from before December 2026 returns nothing.
   */
  reserveAction(runId: string, cleanup: boolean): Result<RunCheck | null>;
}
