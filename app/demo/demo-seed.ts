import type { Run } from "../../src/domain.ts";
import { ago, owner, repairDefaults, uid, type Db } from "./demo-store.ts";
import { newRun, replayScript, type RunHooks } from "./demo-runs.ts";

// Past runs for the demo workspace. Each one replays its script at once, then
// moves its records back in time so the workspace has a believable history.

const STEP_SECONDS = 25;

function past(db: Db, agentName: string, minutesAgo: number, hooks: RunHooks) {
  const agent = db.agents.find((item) => item.name === agentName)!;
  const counts = {
    events: db.events.length,
    evidence: db.evidence.length,
    coverage: db.coverage.length,
    findings: db.findings.length,
  };
  const run = newRun(db, agent, {});
  replayScript(db, run, hooks);
  const start = Date.now() - minutesAgo * 60_000;
  let step = 0;
  const at = () => new Date(start + step++ * STEP_SECONDS * 1000).toISOString();
  run.createdAt = at();
  for (const item of db.events.slice(counts.events)) item.createdAt = at();
  for (const item of db.evidence.slice(counts.evidence)) item.createdAt = at();
  for (const item of db.coverage.slice(counts.coverage)) {
    item.createdAt = run.createdAt;
    item.updatedAt = at();
  }
  const end = at();
  for (const item of db.findings.slice(counts.findings)) {
    item.createdAt = item.observedAt = end;
    item.updatedAt = item.verifiedAt = end;
  }
  // Duplicates update their root's last sighting.
  for (const item of db.findings)
    if (
      item.latestOccurrenceId &&
      db.findings
        .slice(counts.findings)
        .some((value) => value.id === item.latestOccurrenceId)
    )
      item.lastObservedAt = end;
  run.updatedAt = run.completedAt = end;
  run.deadline = Date.parse(run.createdAt) + agent.maxMinutes * 60_000;
  agent.lastRunAt = Date.parse(run.createdAt);
  return run;
}

function fixedCheck(
  db: Db,
  source: Run,
  findingTitle: string,
  minutesAgo: number,
) {
  const finding = db.findings.find(
    (item) => item.fingerprint === findingTitle && !item.duplicateOf,
  )!;
  const agent = db.agents.find((item) => item.id === source.agentId)!;
  const when = ago(minutesAgo);
  const run = newRun(db, agent, {
    createdAt: when,
    updatedAt: when,
    completedAt: when,
    state: "completed",
    phase: "verify",
    actions: 2,
    stopReason: "The saved steps no longer reproduce the bug.",
    fixCheck: {
      findingId: finding.id,
      sourceRunId: source.id,
      assertion: {
        field: "url",
        operator: "contains",
        value: new URL(finding.surface).pathname,
      },
      sourceContext: "explorer",
      target: { kind: "browser", url: finding.surface },
      steps: [
        {
          kind: "browser",
          action: { action: "navigate", url: finding.surface },
        },
      ],
    },
  });
  const evidence = {
    id: uid(),
    runId: run.id,
    createdAt: when,
    phase: "verify" as const,
    kind: "browser",
    action: { action: "navigate", url: finding.surface },
    observation: { url: finding.surface, hasScreenshot: true },
    contextId: "verifier",
    page: "docs-guide" as const,
  };
  db.evidence.push(evidence);
  db.order.set(evidence.id, db.sequence++);
  db.events.push({
    id: uid(),
    runId: run.id,
    createdAt: when,
    message: "The saved steps no longer reproduce the bug.",
  });
  run.fixResult = {
    status: "fixed",
    evidenceId: evidence.id,
    observedAt: when,
  };
  finding.queueState = "fixed";
  finding.closeReason = "The fix check passed.";
  finding.updatedAt = when;
  db.activity.push({
    id: uid(),
    findingId: finding.id,
    actorUserId: "user_demo_maya",
    actor: "maya@example.com",
    kind: "state",
    fromValue: "in_progress",
    toValue: "fixed",
    reason: "The fix check passed.",
    createdAt: when,
  });
}

export function seed(db: Db, hooks: RunHooks) {
  const quiet: RunHooks = { changed: () => {}, completed: () => {} };
  past(db, "Checkout", 60 * 24 * 3, quiet);
  past(db, "Account settings", 60 * 24 * 2 + 200, quiet);
  const docs = past(db, "Docs site", 60 * 24 * 2, quiet);
  past(db, "Checkout", 60 * 5, quiet);
  fixedCheck(db, docs, "docs-signature-link", 60 * 20);

  const search = db.findings.find(
    (item) => item.fingerprint === "docs-search-index",
  )!;
  search.queueState = "planned";
  search.priority = "high";
  search.assigneeId = "user_demo_maya";
  db.activity.push({
    id: uid(),
    findingId: search.id,
    actorUserId: "user_demo_maya",
    actor: "maya@example.com",
    kind: "state",
    fromValue: "triage",
    toValue: "planned",
    createdAt: ago(60 * 30),
  });
  const checkout = db.findings.find(
    (item) =>
      item.fingerprint === "checkout-saved-address" && !item.duplicateOf,
  )!;
  db.notifications.push({
    id: uid(),
    findingId: checkout.id,
    kind: "assigned",
    createdAt: ago(60 * 4),
  });
  checkout.assigneeId = owner;

  // GitHub is connected for the storefront, and a drafted fix awaits review.
  const shop = db.projects.find((item) => item.id === checkout.projectId)!;
  db.github.installations.push({
    installation_id: 51234,
    account: "acme",
    created_at: ago(60 * 24 * 10),
  });
  // Every service is connected, so nothing in the demo asks for setup.
  const repositories = ["acme/storefront", "acme/docs", "acme/account"];
  db.projects.forEach((item, index) => {
    db.repairs[item.id] = {
      ...repairDefaults(),
      enabled: true,
      repository: repositories[index] ?? "acme/storefront",
      installationId: 51234,
    };
    item.repairSettings = db.repairs[item.id];
    item.repairEnabledAt = ago(60 * 24 * 10);
  });
  db.linear.connected = true;
  db.linear.defaults = Object.fromEntries(
    db.projects.map((item) => [
      item.id,
      { id: "team-eng", name: "Engineering" },
    ]),
  );
  db.jira.connected = true;
  db.webhooks.push(
    ...(["slack", "discord"] as const).map((kind) => ({
      kind,
      target: kind === "slack" ? "#qa-alerts" : "#bugs",
      channelName: kind === "slack" ? "qa-alerts" : "bugs",
      workspaceName: "Acme",
      oauthManaged: true,
      updatedAt: ago(60 * 24 * 10),
      lastDeliveryAt: ago(60 * 4),
      lastDeliveryStatus: "delivered" as const,
    })),
  );
  db.logins[shop.id] = true;
  db.github.rules.push({
    id: uid(),
    installation_id: 51234,
    repository_id: 7001,
    repository_name: "acme/storefront",
    agent_id: db.agents.find((item) => item.projectId === shop.id)!.id,
    environment: "production",
    enabled: true,
    created_at: ago(60 * 24 * 10),
  });
  const source = db.runs.find((item) => item.id === checkout.runId)!;
  const agent = db.agents.find((item) => item.id === source.agentId)!;
  const when = ago(60 * 2);
  const sha = "4c1d9e2b7a6f0e3d8c5b2a1f9e8d7c6b5a4f3e2d";
  newRun(db, agent, {
    createdAt: when,
    updatedAt: when,
    completedAt: when,
    state: "completed",
    actions: 4,
    stopReason: "Draft fix ready for review.",
    repair: {
      findingId: checkout.id,
      repository: "acme/storefront",
      baseBranch: "main",
      baseSha: sha,
      startSha: sha,
      branch: `lux/fix-${checkout.fingerprint}`,
      title: `Fix: ${checkout.title}`,
      expected: checkout.expected,
      actual: checkout.actual,
      steps: checkout.steps,
      revision: 1,
    },
    repairResult: {
      number: 41,
      url: "https://github.com/acme/storefront/pull/41",
      commit: "9b2e4f1c7d3a8e6b5c0f2d1a4e7b9c8d3f6a2e1b",
      state: "review",
    },
  });
  db.reviews.push({
    number: 41,
    repository: "acme/storefront",
    title: `Fix: ${checkout.title}`,
    findingId: checkout.id,
    branch: `lux/fix-${checkout.fingerprint}`,
    createdAt: when,
  });
  // Seeded runs were saved out of time order; list them as if made then.
  const runs = db.runs.toSorted((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  const slots = runs
    .map((item) => db.order.get(item.id)!)
    .sort((a, b) => a - b);
  runs.forEach((item, index) => db.order.set(item.id, slots[index]!));
  void hooks;
  db.revision += 1;
}
