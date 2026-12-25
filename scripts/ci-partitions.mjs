import assert from "node:assert/strict";
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  appendFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dependencyPlan, testInventory } from "./ci-plan.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { caseTasks, caseDurations } from "./test-cases.mjs";
import { balancedTestShards } from "./test-shards.mjs";
import { productionBuildIdentity } from "./ci-production-build.mjs";

export const workerCases = ["pause", "continuation", "lifecycle", "report"];
export function validateAdmissionProof(proof) {
  assert.equal(proof.passed, true);
  assert.equal(proof.openaiCreditStartsBlocked, true);
  assert.equal(proof.ownKeyStartsWithManagedApi, true);
  return proof;
}
export function configuredPartitionCounts(value) {
  // Keep the previous topology as the upgrade default. The trusted workflow
  // supplies its own counts, so candidate edits cannot reinterpret its matrix.
  if (value === undefined) return { unit: 4, browser: 8, hosted: 3 };
  const counts = JSON.parse(value);
  assert.deepEqual(Object.keys(counts).sort(), ["browser", "hosted", "unit"]);
  for (const [suite, maximum] of Object.entries({
    unit: 8,
    browser: 12,
    hosted: 6,
  }))
    assert(
      Number.isInteger(counts[suite]) &&
        counts[suite] >= 1 &&
        counts[suite] <= maximum,
      "Invalid CI partition count.",
    );
  return counts;
}
export const partitionCounts = configuredPartitionCounts(
  process.env.LUX_CI_PARTITION_COUNTS,
);
const estimates = JSON.parse(
  await readFile(new URL("ci-test-durations.json", import.meta.url), "utf8"),
);
/** @param {{root?: string, env?: Record<string, string | undefined>, selectUi?: boolean}} options */
export async function fullInventory({
  root = process.cwd(),
  env = process.env,
  selectUi = true,
} = {}) {
  const { unit, browser, hosted, ui } = testInventory(root);
  let selectedUi = ui;
  if (env.CANDIDATE) {
    assert.match(
      env.CANDIDATE,
      /^[a-f0-9]{40}$/,
      "Invalid integration candidate.",
    );
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    assert.equal(
      git("rev-parse", "HEAD"),
      env.CANDIDATE,
      "Integration candidate differs from checked source.",
    );
    // Only the upgraded trusted workflow enables graph selection. Older
    // workflows have no dependencies in their gate and retain full UI coverage.
    if (
      selectUi &&
      env.LUX_CI_UI_SCOPE === "candidate" &&
      env.VALIDATE_MAIN !== "true" &&
      env.LUX_CI_DIAGNOSTIC !== "true"
    ) {
      // The admitted queue candidate is a two-parent merge. A root, ordinary
      // commit, or shallow/missing base cannot justify omitting UI coverage.
      // rev-list reads only the commit. `git show` on a merge also loads the
      // blobs of deleted files, which a blobless checkout without
      // credentials cannot fetch.
      const parents = git("rev-list", "--parents", "-n", "1", "HEAD")
        .split(" ")
        .filter(Boolean)
        .slice(1);
      if (parents.length === 2) {
        let changed;
        try {
          assert.match(parents[0], /^[a-f0-9]{40}$/);
          git("cat-file", "-e", `${parents[0]}^{commit}`);
          changed = execFileSync(
            "git",
            [
              "diff",
              "--no-renames",
              "--name-only",
              "-z",
              parents[0],
              env.CANDIDATE,
            ],
            { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
          )
            .split("\0")
            .filter(Boolean);
        } catch {
          // Missing history or an unreadable diff requires the full UI suite.
        }
        if (changed) selectedUi = dependencyPlan({ root, changed }).ui;
      }
    }
  }
  return {
    unit,
    browser: [...new Set([...browser, ...selectedUi])].sort(),
    hosted,
  };
}
export function partitionPlan(inventory, counts = partitionCounts) {
  const partitions = [];
  for (const suite of ["unit", "browser", "hosted"]) {
    assert(inventory[suite]?.length, `Empty ${suite} inventory.`);
    const tasks = caseTasks(suite, inventory[suite]);
    const duration = caseDurations(tasks, estimates[suite]);
    const groups = balancedTestShards(
      tasks.map((task) => task.id).sort(),
      duration,
      counts[suite],
    );
    for (const [index, ids] of groups.entries()) {
      assert(ids.length, `Empty ${suite} partition.`);
      partitions.push({ suite, shard: index + 1, tasks: ids });
    }
  }
  for (const suite of ["prepare", "contracts", "security", "local"])
    partitions.push({ suite, shard: 1, tasks: [suite] });
  for (const [index, task] of ["worker"].entries())
    partitions.push({ suite: "images", shard: index + 1, tasks: [task] });
  for (const [index, task] of workerCases.entries())
    partitions.push({ suite: "worker", shard: index + 1, tasks: [task] });
  return partitions;
}
export function verifyPartitions(plan, receipts, identity) {
  assert.equal(
    receipts.length,
    plan.length,
    "Missing or duplicate CI partitions.",
  );
  const seen = new Set();
  for (const receipt of receipts) {
    for (const key of ["sourceSha", "runId", "runAttempt"])
      assert.equal(receipt[key], identity[key], `CI partition ${key} changed.`);
    assert.equal(receipt.passed, true, "A required CI partition failed.");
    const key = `${receipt.suite}/${receipt.shard}`;
    assert(!seen.has(key), "Duplicate CI partition.");
    seen.add(key);
    const expected = plan.find(
      (p) => p.suite === receipt.suite && p.shard === receipt.shard,
    );
    assert(expected, "Unknown CI partition.");
    assert.deepEqual(
      [...receipt.tasks].sort(),
      [...expected.tasks].sort(),
      "CI case coverage changed.",
    );
  }
}
export function partitionIdentity() {
  const identity = productionBuildIdentity();
  return {
    sourceSha: identity.sha,
    runId: identity.runId,
    runAttempt: identity.runAttempt,
  };
}
export function partitionFailures(plan, receipts, identity) {
  return plan.flatMap((partition) => {
    const matches = receipts.filter(
      (receipt) =>
        receipt.suite === partition.suite && receipt.shard === partition.shard,
    );
    const receipt = matches[0];
    const invalid =
      matches.length !== 1 ||
      ["sourceSha", "runId", "runAttempt"].some(
        (key) => receipt[key] !== identity[key],
      );
    if (invalid)
      return [
        {
          suite: partition.suite,
          shard: partition.shard,
          kind: matches.length ? "invalid" : "missing",
        },
      ];
    if (receipt.passed === true) return [];
    return [
      {
        suite: partition.suite,
        shard: partition.shard,
        kind: receipt.diagnostic?.failedTests?.length
          ? "test-failure"
          : "failed",
        ...(receipt.diagnostic ? { diagnostic: receipt.diagnostic } : {}),
      },
    ];
  });
}
async function partitionReceipt(suite, shard, passed) {
  // Non-browser partition ownership is independent of optional UI selection.
  // In particular, the security job keeps its dependency-free receipt writer.
  const plan = partitionPlan(
    await fullInventory({ selectUi: suite === "browser" }),
  );
  const partition = plan.find((p) => p.suite === suite && p.shard === shard);
  assert(partition, "Unknown CI partition.");
  let tasks = partition.tasks;
  let diagnostic;
  let receiptError;
  const proofs = {};
  try {
    if (["unit", "browser", "hosted"].includes(suite)) {
      const actual = JSON.parse(
        await readFile(`test-results/suite-${suite}.json`, "utf8"),
      );
      assert.equal(actual.sourceSha, partitionIdentity().sourceSha);
      diagnostic = {
        seed: actual.seed,
        files: actual.files,
        failedTests: actual.failedTests || [],
        concurrency: actual.concurrency,
        databasesRemoved: actual.databasesRemoved,
      };
      if (passed) {
        assert.equal(actual.passed, true);
        assert.equal(actual.databasesRemoved, true);
      }
      assert.equal(actual.shard.index, shard);
      tasks = actual.tasks;
    }
    const read = async (path) => JSON.parse(await readFile(path, "utf8"));
    if (passed && suite === "worker") {
      // Parallel scenarios leave one receipt each; a single scenario leaves one.
      const worker = await read(
        `test-results/worker-cases-${tasks[0]}.json`,
      ).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return read("test-results/worker-cases.json");
      });
      assert.equal(worker.sourceSha, partitionIdentity().sourceSha);
      assert.equal(worker.passed, true);
      assert.equal(worker.workersRemoved, true);
      assert.deepEqual(worker.cases, tasks);
      proofs.worker = worker;
    }
    if (passed && suite === "unit") {
      const owns = (file) => partition.tasks.includes(`test/${file}.test.ts`);
      if (owns("managed-payments"))
        assert.equal(
          (proofs.payments = await read(
            "test-results/managed-payments/receipt.json",
          )).passed,
          true,
        );
      if (owns("managed-cleanup"))
        assert.equal(
          (proofs.cleanup = await read(
            "test-results/managed-cleanup/receipt.json",
          )).passed,
          true,
        );
      if (owns("payment-choice")) {
        proofs.admission = validateAdmissionProof(
          await read("test-results/payment-choice/receipt.json"),
        );
      }
      if (owns("prepaid-settlement"))
        assert.equal(
          (proofs.settlement = await read(
            "test-results/prepaid-settlement/receipt.json",
          )).laterRunSettled,
          true,
        );
    }
    if (passed && suite === "prepare") {
      const contract = await read("test-results/release-contract.json");
      assert.equal(contract.sourceSha, partitionIdentity().sourceSha);
      assert.equal(contract.passed, true);
      proofs.packagedContract = contract;
    }
    if (passed && suite === "contracts") {
      proofs.trace = await read("test-results/agent-traces/receipt.json");
      assert(
        proofs.trace.runId && proofs.trace.checks.includes("No browser errors"),
      );
      proofs.review = await read("artifacts/reviews/lintapple.json");
    }
    if (passed && suite === "security") {
      proofs.security = await read("test-results/ci-security.json");
      assert.equal(proofs.security.sourceSha, partitionIdentity().sourceSha);
      assert.equal(proofs.security.passed, true);
    }
    if (passed && suite === "local") {
      proofs.local = await read("test-results/local-browser.json");
      assert.equal(proofs.local.passed, true);
      assert.equal(
        (await read("test-results/checked-worker.json")).sha,
        partitionIdentity().sourceSha,
      );
    }
  } catch (error) {
    receiptError = error;
    passed = false;
    if (!diagnostic && ["unit", "browser", "hosted"].includes(suite)) {
      try {
        const checkpoint = JSON.parse(
          await readFile(`test-results/failures-${suite}.json`, "utf8"),
        );
        assert.equal(checkpoint.sourceSha, partitionIdentity().sourceSha);
        const { sourceSha: _sourceSha, ...saved } = checkpoint;
        diagnostic = saved;
      } catch {
        /* Missing or stale checkpoints cannot supply diagnostics. */
      }
    }
  }
  return {
    receiptError,
    receipt: {
      ...partitionIdentity(),
      suite,
      shard,
      tasks,
      passed,
      proofs,
      diagnostic,
    },
  };
}
// One job can own several partitions. Each keeps its own receipt and proofs, and
// the job's result applies to all of them.
export async function savePartitions(partitions, passed) {
  const results = [];
  for (const { suite, shard } of partitions)
    results.push(await partitionReceipt(suite, shard, passed));
  const receipts = results.map(({ receipt }) => receipt);
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/ci-partition.json",
    JSON.stringify(receipts.length === 1 ? receipts[0] : receipts, null, 2) +
      "\n",
  );
  // A job on GitHub's machines cannot reach the CI artifact store. The gate
  // reads its receipts from these job outputs instead.
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      receipts
        .map(
          (receipt) =>
            `${receipt.suite}-${receipt.shard}=${JSON.stringify(receipt)}
`,
        )
        .join(""),
    );
  const failure = results.find(({ receiptError }) => receiptError);
  if (failure) throw failure.receiptError;
}
export const savePartition = (suite, shard, passed) =>
  savePartitions([{ suite, shard }], passed);
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, suite, shard] = process.argv.slice(2);
  if (mode === "plan") {
    await mkdir("test-results", { recursive: true });
    const inventory = await fullInventory();
    await writeFile(
      "test-results/ci-plan.json",
      JSON.stringify(inventory, null, 2) + "\n",
    );
    const plan = partitionPlan(inventory);
    if (suite) {
      const partition = plan.find(
        (partition) =>
          partition.suite === suite && partition.shard === Number(shard),
      );
      assert(partition, "Unknown setup partition.");
      if (process.env.GITHUB_OUTPUT)
        await appendFile(
          process.env.GITHUB_OUTPUT,
          `needs-ffmpeg=${partition.tasks.includes("test/repair.test.ts")}\n`,
        );
    }
    console.log(JSON.stringify(plan));
  } else if (mode === "receipt") {
    const names = process.argv.slice(3);
    assert(names.length > 0 && names.length % 2 === 0, "Name each partition.");
    await savePartitions(
      names.flatMap((name, index) =>
        index % 2 ? [] : [{ suite: name, shard: Number(names[index + 1]) }],
      ),
      process.env.CI_PARTITION_RESULT === "success",
    );
  } else if (mode === "verify") {
    const directory = ".cache/ci-results";
    const receipts = [];
    for (const name of await readdir(directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    }))
      receipts.push(
        ...[
          JSON.parse(
            await readFile(join(directory, name, "ci-partition.json"), "utf8"),
          ),
        ].flat(),
      );
    // A job that never wrote its receipt leaves an empty output. The plan below
    // reports it as a missing partition.
    for (const output of Object.values(
      JSON.parse(process.env.CI_JOB_RECEIPTS || "{}"),
    ))
      if (output) receipts.push(JSON.parse(output));
    const plan = partitionPlan(await fullInventory());
    const identity = productionBuildIdentity();
    await mkdir("test-results", { recursive: true });
    const failure = {
      ...partitionIdentity(),
      queueAttempt: Number(process.env.QUEUE_ATTEMPT || "1"),
      partitions: partitionFailures(plan, receipts, partitionIdentity()),
    };
    await writeFile(
      "test-results/integration-failure.json",
      JSON.stringify(failure, null, 2) + "\n",
    );
    if (failure.partitions.length && process.env.GITHUB_STEP_SUMMARY)
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `Release blocked. Failed partitions and test seeds are saved in the queue-gate artifact.\n\n\`\`\`json\n${JSON.stringify(failure, null, 2)}\n\`\`\`\n`,
      );
    verifyPartitions(plan, receipts, partitionIdentity());
    await writeFile(
      "receipt.json",
      JSON.stringify(
        {
          sha: identity.sha,
          tree: identity.tree,
          runId: Number(identity.runId),
          runAttempt: Number(identity.runAttempt),
          queueAttempt: Number(process.env.QUEUE_ATTEMPT || "1"),
          partitions: receipts,
          passed: true,
        },
        null,
        2,
      ) + "\n",
    );
    await writeFile(
      "test-results/verification.json",
      JSON.stringify({
        sourceSha: identity.sha,
        suite: "all",
        stages: receipts.map((r) => ({
          command: r.suite,
          args: r.tasks,
          state: "passed",
          exitCode: 0,
        })),
      }) + "\n",
    );
  } else throw Error("Choose plan, receipt, or verify.");
}
