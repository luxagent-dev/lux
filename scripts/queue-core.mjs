import assert from "node:assert/strict";

/** @typedef {{sha:string,tree:string,base:string,head:string,branch?:string}} Candidate */
/** @typedef {{owner:string,sha:string,mainSha:string,tree:string,integrationRunId:number,prs:number[],heads:string[],selectedAt:string,cleanupComplete?:boolean,passed?:boolean,receipt?:object,abandonedAt?:string}} Release */
/** @typedef {{number:number,head:string,phase:string,queuedAt:string,separateRelease:boolean,attempts?:number,base?:string,candidate?:Candidate,integrationRunId?:number,integrationConclusion?:string,mainSha?:string,mergedAt?:string,checkId?:number,error?:string,release?:Release}} Entry */
/** @returns {{version:number,entries:Entry[],release:Release|null,deployed:Release|null}} */
export const emptyState = () => ({
  version: 1,
  entries: [],
  release: null,
  deployed: null,
});

export class Queue {
  constructor(cloud, state) {
    this.cloud = cloud;
    this.state = state;
  }
  async save() {
    await this.cloud.save(this.state);
  }
  async notify(entry, phase, message) {
    await this.cloud.status(entry, phase, message);
    await this.save();
  }
  hasCapacity() {
    return (
      this.state.entries.filter((e) =>
        ["queued", "testing", "merging"].includes(e.phase),
      ).length < 50
    );
  }
  async submit(number) {
    const pr = await this.cloud.pull(number);
    assert(
      pr.state === "open" &&
        !pr.draft &&
        pr.base === "main" &&
        pr.repository === "gholtzap/lux",
      "Submit a ready Lux pull request to main.",
    );
    const existing = this.state.entries.find(
      (e) => e.number === number && e.head === pr.head,
    );
    if (existing) return existing;
    assert(this.hasCapacity(), "The merge queue is full.");
    const entry = {
      number,
      head: pr.head,
      phase: "queued",
      queuedAt: new Date().toISOString(),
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
  async advance() {
    const entry =
      this.state.entries.find((e) =>
        ["testing", "merging"].includes(e.phase),
      ) || this.state.entries.find((e) => e.phase === "queued");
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
          this.state.entries.filter((e) =>
            ["merged", "releasing"].includes(e.phase),
          ).length >= 3
        )
          return;
        if (!(await this.cloud.ready(entry))) return;
        entry.base = main;
        entry.candidate = await this.cloud.candidate(
          entry.number,
          main,
          entry.head,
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
      if (!checked || checked.status !== "completed") return;
      entry.integrationRunId = checked.runId;
      entry.integrationConclusion = checked.conclusion;
      assert(checked.conclusion === "success", "Integration checks failed.");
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
  async selectRelease(owner) {
    if (this.state.release)
      return this.state.release.owner === owner ? this.state.release : null;
    if (
      this.state.entries.some(
        (e) =>
          ["verified", "release-failed"].includes(e.phase) &&
          e.release?.owner === owner,
      )
    )
      return null;
    const pending = this.state.entries.filter((e) => e.phase === "merged");
    if (!pending.length) return null;
    const selected = [pending[0]];
    if (!pending[0].separateRelease)
      for (const entry of pending.slice(1, 3)) {
        if (entry.separateRelease) break;
        selected.push(entry);
      }
    const last = selected.at(-1);
    const release = {
      owner,
      sha: last.candidate.sha,
      mainSha: last.mainSha,
      tree: last.candidate.tree,
      integrationRunId: last.integrationRunId,
      prs: selected.map((e) => e.number),
      heads: selected.map((e) => e.head),
      selectedAt: new Date().toISOString(),
    };
    this.state.release = release;
    for (const e of selected) e.phase = "releasing";
    await this.save();
    return release;
  }
  async retry(number) {
    const pr = await this.cloud.pull(number);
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
    delete entry.error;
    await this.save();
    await this.notify(
      entry,
      "queued",
      "An operator requested one integration retry.",
    );
    return entry;
  }
  async abandonRelease() {
    const release = this.state.release;
    assert(
      release?.passed === false && release.cleanupComplete === true,
      "Confirm release failure and cleanup before releasing its owner.",
    );
    release.abandonedAt = new Date().toISOString();
    for (const entry of this.state.entries.filter((e) =>
      release.prs.some(
        (number, index) =>
          number === e.number && release.heads[index] === e.head,
      ),
    )) {
      entry.phase = "release-failed";
      entry.release = { ...release };
      await this.notify(
        entry,
        "failure",
        "Production verification failed. Cleanup is confirmed. The release was closed by an operator.",
      );
    }
    this.state.release = null;
    await this.save();
  }
  async finishRelease(owner, passed, cleanupComplete, receipt = {}) {
    const release = this.state.release;
    assert(release?.owner === owner, "This job does not own the release.");
    release.cleanupComplete = cleanupComplete;
    release.passed = passed;
    release.receipt = receipt;
    if (passed && cleanupComplete) {
      for (const e of this.state.entries.filter((e) =>
        release.prs.some(
          (number, index) =>
            number === e.number && release.heads[index] === e.head,
        ),
      )) {
        e.phase = "verified";
        e.release = { ...release };
        await this.notify(
          e,
          "verified",
          "Production deployment, billing, and cleanup passed.",
        );
      }
      this.state.deployed = { ...release };
      this.state.release = null;
    }
    await this.save();
  }
}
