import assert from "node:assert/strict";
import { batchSource, isReadyMainPull } from "./batch-release.mjs";
import {
  batchReleaseAdmission,
  acceptanceRunLimitMicros,
} from "./release-allowance.mjs";
import {
  preAcceptanceCheckpoint,
  rejectedAcceptanceSetup,
} from "./queue-reconcile.mjs";
import { repository } from "../src/repository.ts";

/** @typedef {{sha:string,tree:string,base:string,head:string,branch?:string}} Candidate */
/** @typedef {{sha?:string,runId?:string,passed?:boolean,cleanupComplete?:boolean,recordsRemoved?:boolean,chargeStable?:boolean,testNotCreated?:boolean,estimatedMicros?:number,error?:string}} Acceptance */
/** @typedef {{owner:string,sha:string,mainSha:string,tree:string,integrationRunId:number,prs:number[],heads:string[],selectedAt:string,requestedAt?:string,requestTimeSource?:string,acceptanceReservedMicros?:number,liveAcceptance?:boolean,devSha?:string,phase?:"selected"|"verified"|"failed"|"blocked"|"deferred",error?:string,acceptance?:Acceptance,outcome?:object,alertId?:number,cleanupComplete?:boolean,passed?:boolean,receipt?:object,abandonedAt?:string,preparationRetryRequestedAt?:string}} Release */
/** @typedef {{number:number,head:string,phase:string,queuedAt:string,requestedAt?:string,separateRelease:boolean,devSha?:string,attempts?:number,base?:string,candidate?:Candidate,integrationRunId?:number,integrationConclusion?:string,integrationFailure?:{partitions:Array<{suite:string,shard:number,kind:string,diagnostic?:object}>},mainSha?:string,mergedAt?:string,checkId?:number,error?:string,release?:Release}} Entry */
/** @returns {{version:number,entries:Entry[],release:Release|null,deployed:Release|null}} */
export const emptyState = () => ({
  version: 1,
  entries: [],
  release: null,
  deployed: null,
});

export class PullAdmissionError extends Error {}

export class Queue {
  constructor(
    cloud,
    state,
    {
      batchOnly = false,
      acceptanceAllowanceCents = "",
      liveAcceptance = true,
    } = {},
  ) {
    this.batchOnly = batchOnly;
    this.acceptanceAllowanceCents = acceptanceAllowanceCents;
    this.liveAcceptance = liveAcceptance;
    this.cloud = cloud;
    this.state = state;
  }
  async save() {
    await this.cloud.save(this.state);
  }
  async notify(entry, phase, message) {
    const previous = entry.checkId;
    await this.cloud.status(entry, phase, message);
    // Updating an existing check leaves the queue untouched. Reading its ref
    // again here can return the parent of the commit we just wrote.
    if (entry.checkId !== previous) await this.save();
  }
  hasCapacity() {
    return (
      this.state.entries.filter(
        (e) =>
          ["queued", "testing", "merging"].includes(e.phase) &&
          (!this.batchOnly || e.devSha),
      ).length < 50
    );
  }
  async submit(number, { requestedAt } = {}) {
    if (requestedAt !== undefined) {
      const time = Date.parse(requestedAt);
      assert(
        Number.isFinite(time) && time >= 0 && time <= Date.now(),
        "Invalid release request time.",
      );
      requestedAt = new Date(time).toISOString();
    }
    const pr = await this.cloud.pull(number);
    if (!isReadyMainPull(pr))
      throw new PullAdmissionError("Submit a ready Lux pull request to main.");
    const devSha = batchSource(pr);
    if (this.batchOnly && !devSha)
      throw new PullAdmissionError(
        "Only scheduled dev batches may enter the production queue.",
      );
    const existing = this.state.entries.find(
      (e) => e.number === number && e.head === pr.head,
    );
    if (existing) return existing;
    assert(this.hasCapacity(), "The merge queue is full.");
    const entry = {
      number,
      head: pr.head,
      ...(devSha ? { devSha } : {}),
      phase: "queued",
      queuedAt: new Date().toISOString(),
      ...(requestedAt ? { requestedAt } : {}),
      separateRelease: pr.files.some((p) =>
        /^(migrations\/|\.github\/|scripts\/(queue|release)|src\/(billing|prepaid|funded|security|auth))/.test(
          p,
        ),
      ),
    };
    this.state.entries.push(entry);
    await this.save();
    await this.notify(entry, "queued", "Waiting for the merge controller.");
    return entry;
  }
  async advance({ held = false } = {}) {
    const entry =
      this.state.entries.find(
        (e) =>
          ["testing", "merging"].includes(e.phase) &&
          (!this.batchOnly || e.devSha),
      ) ||
      this.state.entries.find(
        (e) => e.phase === "queued" && (!this.batchOnly || e.devSha),
      );
    if (!entry) return;
    try {
      const pr = await this.cloud.pull(entry.number);
      if (entry.phase === "merging" && pr.merged)
        return await this.merged(entry, {
          sha: pr.mergeSha,
          tree: await this.cloud.tree(pr.mergeSha),
        });
      assert(
        pr.state === "open" && pr.head === entry.head && !pr.draft,
        "The submitted pull request head changed or closed. Submit its new head.",
      );
      const main = await this.cloud.main();
      if (entry.phase === "queued") {
        if (
          this.state.entries.filter(
            (e) =>
              ["merged", "releasing"].includes(e.phase) &&
              (!this.batchOnly || e.devSha),
          ).length >= (held ? 50 : 3)
        )
          return;
        if (!(await this.cloud.ready(entry))) return;
        entry.base = main;
        entry.candidate = await this.cloud.candidate(
          entry.number,
          main,
          entry.head,
        );
        if (entry.devSha)
          assert.equal(
            entry.candidate.tree,
            await this.cloud.tree(entry.devSha),
            "The integration tree differs from the pinned dev source.",
          );
        entry.phase = "testing";
        await this.save();
        await this.cloud.dispatch(entry);
        await this.notify(
          entry,
          "testing",
          "Testing this head with the current main commit.",
        );
        return;
      }
      assert(
        main === entry.base,
        "The integration base changed. Submit this head again after review.",
      );
      const checked = await this.cloud.integration(entry);
      if (checked?.status !== "completed") return;
      entry.integrationRunId = checked.runId;
      entry.integrationConclusion = checked.conclusion;
      if (checked.integrationFailure)
        entry.integrationFailure = checked.integrationFailure;
      assert(
        checked.conclusion === "success",
        `Integration checks failed. Inspect https://github.com/${repository}/actions/runs/${checked.runId} and bun run release:diagnose before retrying.`,
      );
      assert(
        checked.sha === entry.candidate.sha &&
          checked.tree === entry.candidate.tree,
        "The checked source does not match the merge candidate.",
      );
      entry.phase = "merging";
      await this.save();
      await this.notify(
        entry,
        "success",
        "The exact integration candidate passed all checks.",
      );
      return await this.merged(entry, await this.cloud.merge(entry));
    } catch (error) {
      entry.phase =
        entry.phase === "merging" && error.uncertain ? "merging" : "failed";
      entry.error = error.message;
      await this.save();
      await this.notify(
        entry,
        entry.phase === "merging" ? "merging" : "failure",
        error.message,
      );
    }
  }
  async merged(entry, result) {
    assert(
      result.tree === entry.candidate.tree,
      "The merged tree differs from the checked tree. Release is blocked.",
    );
    entry.mainSha = result.sha;
    entry.phase = "merged";
    entry.mergedAt = new Date().toISOString();
    await this.save();
    await this.notify(
      entry,
      "merged",
      "Merged. Waiting for the production release receipt.",
    );
  }
  async selectRelease(
    owner,
    { held = false, attempt = 1, batchAll = false } = {},
  ) {
    assert(Number.isSafeInteger(attempt) && attempt > 0);
    if (held) return null;
    if (this.state.release)
      return this.state.release.owner === owner ? this.state.release : null;
    if (
      this.batchOnly &&
      batchReleaseAdmission(this.state, {
        QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: this.acceptanceAllowanceCents,
        QUEUE_LIVE_ACCEPTANCE_ENABLED: String(this.liveAcceptance),
      }).state === "held"
    )
      return null;
    if (
      attempt > 1 ||
      this.state.entries.some((e) => e.release?.owner === owner)
    )
      return null;
    const pending = this.state.entries.filter(
      (e) => e.phase === "merged" && (!this.batchOnly || e.devSha),
    );
    if (!pending.length) return null;
    assert(
      !batchAll || pending.length <= 50,
      "Combined release exceeds 50 changes.",
    );
    const selected = batchAll ? pending : [pending[0]];
    if (!batchAll && !pending[0].separateRelease)
      for (const entry of pending.slice(1, 3)) {
        if (entry.separateRelease) break;
        selected.push(entry);
      }
    const last = selected.at(-1);
    const starts = selected
      .map((entry) => entry.requestedAt || entry.queuedAt)
      .filter((value) => Number.isFinite(Date.parse(value)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const release = {
      ...(starts.length
        ? {
            requestedAt: starts[0],
            requestTimeSource: selected.every((entry) => entry.requestedAt)
              ? "release-request"
              : "queue-admission",
          }
        : {}),
      owner,
      sha: last.candidate.sha,
      mainSha: last.mainSha,
      tree: last.candidate.tree,
      integrationRunId: last.integrationRunId,
      liveAcceptance: this.liveAcceptance,
      ...(last.devSha ? { devSha: last.devSha } : {}),
      ...(this.batchOnly
        ? {
            acceptanceReservedMicros: this.liveAcceptance
              ? acceptanceRunLimitMicros
              : 0,
          }
        : {}),
      prs: selected.map((e) => e.number),
      heads: selected.map((e) => e.head),
      selectedAt: new Date().toISOString(),
      phase: "selected",
    };
    this.state.release = release;
    for (const e of selected) e.phase = "releasing";
    await this.save();
    return release;
  }
  async retry(number) {
    const pr = await this.cloud.pull(number);
    assert(
      !this.batchOnly || batchSource(pr),
      "Only scheduled batches may retry integration.",
    );
    const entry = this.state.entries.find(
      (e) => e.number === number && e.head === pr.head,
    );
    assert(entry, "Submit the current pull request head first.");
    if (entry.phase !== "failed") return entry;
    assert(
      pr.state === "open" && !pr.merged,
      "A merged or closed pull request cannot retry integration.",
    );
    assert(
      !entry.integrationFailure?.partitions.some(
        (partition) => partition.kind === "test-failure",
      ),
      "Fix the failing tests and push a new head. Read bun run release:diagnose for the saved failure evidence.",
    );
    assert(
      (entry.attempts || 1) < 2,
      "This head has used its integration retry. Fix the cause and push a new head.",
    );
    entry.attempts = (entry.attempts || 1) + 1;
    entry.phase = "queued";
    delete entry.candidate;
    delete entry.base;
    delete entry.checkId;
    delete entry.integrationRunId;
    delete entry.integrationConclusion;
    delete entry.integrationFailure;
    delete entry.error;
    await this.save();
    await this.notify(
      entry,
      "queued",
      "An operator requested one integration retry.",
    );
    return entry;
  }
  async retryPreparation(owner) {
    assert(
      /^\d+$/.test(owner || ""),
      "Provide the failed preparation workflow run ID.",
    );
    assert(
      !this.state.release,
      "A production release still owns the release slot.",
    );
    const entries = this.state.entries.filter(
      (entry) => entry.release?.owner === owner,
    );
    assert(entries.length, "No failed preparation matches this workflow run.");
    for (const entry of entries) {
      const release = entry.release;
      assert(
        entry.phase === "release-failed" &&
          release?.passed === false &&
          release.cleanupComplete === true &&
          !release.acceptance?.runId &&
          (preAcceptanceCheckpoint(release, release.outcome) ||
            (rejectedAcceptanceSetup(release.acceptance, release.sha) &&
              release.acceptance?.testNotCreated === true &&
              release.acceptance.cleanupComplete === true &&
              release.acceptance.recordsRemoved === true &&
              release.acceptance.chargeStable === true &&
              release.acceptance.estimatedMicros === 0)),
        "Retry requires confirmed cleanup and a matching checkpoint before paid acceptance.",
      );
    }
    const at = new Date().toISOString();
    for (const entry of entries) {
      entry.phase = "merged";
      entry.release.preparationRetryRequestedAt = at;
    }
    await this.save();
    return entries;
  }
  async deferRelease(owner) {
    const release = this.state.release;
    assert.equal(release?.owner, owner);
    release.phase = "deferred";
    release.cleanupComplete = true;
    const entries = this.state.entries.filter((e) =>
      release.prs.some(
        (number, index) =>
          e.number === number && e.head === release.heads[index],
      ),
    );
    for (const entry of entries) {
      entry.phase = "merged";
      entry.release = { ...release };
    }
    this.state.release = null;
    await this.save();
    for (const entry of entries)
      await this.notify(
        entry,
        "merged",
        "Deployment was held before it started. Waiting for release admission.",
      );
  }
  async abandonRelease() {
    const release = this.state.release;
    assert(
      release?.passed === false && release.cleanupComplete === true,
      "Confirm release failure and cleanup before releasing its owner.",
    );
    release.abandonedAt = new Date().toISOString();
    const entries = this.state.entries.filter((e) =>
      release.prs.some(
        (number, index) =>
          number === e.number && release.heads[index] === e.head,
      ),
    );
    for (const entry of entries) {
      entry.phase = "release-failed";
      entry.release = { ...release };
    }
    this.state.release = null;
    await this.save();
    for (const entry of entries)
      await this.notify(
        entry,
        "failure",
        "Production release failed. Cleanup is confirmed; review the saved receipt.",
      );
  }
  async finishRelease(owner, passed, cleanupComplete, receipt = {}) {
    const release = this.state.release;
    assert(release?.owner === owner, "This job does not own the release.");
    release.phase =
      passed && cleanupComplete
        ? "verified"
        : cleanupComplete
          ? "failed"
          : "blocked";
    release.cleanupComplete = cleanupComplete;
    release.passed = passed;
    if (passed) delete release.error;
    release.receipt = receipt;
    const entries = this.state.entries.filter((e) =>
      release.prs.some(
        (number, index) =>
          number === e.number && release.heads[index] === e.head,
      ),
    );
    if (passed && cleanupComplete) {
      for (const e of entries) {
        e.phase = "verified";
        e.release = { ...release };
      }
      this.state.deployed = { ...release };
      this.state.release = null;
    }
    await this.save();
    if (passed && cleanupComplete)
      await this.cloud.resolveReleaseAlert?.(release);
    if (passed && cleanupComplete)
      for (const entry of entries)
        await this.notify(
          entry,
          "verified",
          release.liveAcceptance === false
            ? "Production deployment and canonical HTTP check passed. Paid live acceptance was not requested."
            : "Production deployment, billing, and cleanup passed.",
        );
  }
}
