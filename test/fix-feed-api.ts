import { enqueueAutomaticVerification } from "../src/verification-dispatch.ts";
import { seal } from "../src/secrets.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";
import { saveNativeCheck } from "../src/native-execution.ts";
// End-to-end contract: real PostgreSQL, bounded local S3 HTTP fixture, real
// hosted handlers and MCP tools. No providers, paid sessions, or production APIs.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { projectSchema, agentSchema, evidenceText } from "../src/domain.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { AgentsAPI } from "../src/provider.ts";
const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && new URL(url).pathname.startsWith("/lux_test_"),
  "Use a disposable test database.",
);
const pool = new Pool({ connectionString: url });
const schema = `feed_${randomUUID().replaceAll("-", "")}`;
await pool.query(`CREATE SCHEMA ${schema}`);
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const isolated = new Pool({ connectionString: scoped.href });
await migrate(isolated);
const objects = new Map<string, Buffer>();
const s3 = createServer(async (req, res) => {
  const key = (req.url || "").split("?")[0]!;
  if (req.method === "PUT") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    objects.set(key, Buffer.concat(chunks));
    res.end();
    return;
  }
  const value = objects.get(key);
  if (!value) {
    res.writeHead(404, { "content-type": "application/xml" });
    res.end("<Error><Code>NoSuchKey</Code></Error>");
    return;
  }
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": String(value.length),
  });
  res.end(value);
});
await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "synthetic";
process.env.AWS_SECRET_ACCESS_KEY = "synthetic";
process.env.S3_BUCKET = "fixture";
process.env.APP_ORIGIN = "https://lux.example.test";
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.CLERK_SECRET_KEY = "synthetic";
process.env.LUX_CSRF_SECRET = "synthetic-csrf-secret";
const owner = `clerk:user_${randomUUID()}`;
const store = new PostgresStore(owner, isolated);
const reader = owner.slice(6);
const receipts: string[] = [];
const api = async (
  path: string,
  method = "GET",
  body?: unknown,
  user = reader,
) =>
  hostedAPI(
    new Request(`https://lux.example.test/api${path}`, {
      method,
      headers: {
        origin: "https://lux.example.test",
        "x-lux-csrf": csrf(owner),
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    owner,
    undefined,
    store,
    { userId: user },
  );
try {
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://store.example" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id }),
  );
  const run = await store.insert("run", {
    agentId: agent.id,
    state: "completed",
    phase: "explore",
    actions: 0,
    deadline: Date.now() + 60000,
    snapshot: { project, agent },
    startedAt: new Date().toISOString(),
    sessionId: "session",
    completedAt: new Date().toISOString(),
  } as any);
  const path = "/workspace/outputs/checkout.webm";
  const evidence = await store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_report",
    contextId: run.id,
    action: { action: "Checkout" },
    observation: {
      body: `Reproduction: ${path}`,
      url: "https://store.example/checkout",
    },
  });
  const finding = await store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Discount blocks checkout",
    impact: "Customers cannot place orders.",
    suggestedFix: "Clear the removed discount.",
    status: "confirmed",
    severity: "medium",
    surface: "https://store.example/checkout",
    expected: "Order placed.",
    actual: "Discount validation fails.",
    steps: "Remove the discount and place an order.",
    basis: "Observed",
    evidenceIds: [evidence.id],
    fingerprint: "discount",
  });
  const clip = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(300000, 4),
  ]);
  let reads = 0;
  const provider = Object.assign(new AgentsAPI("sk-test-feed"), {
    client: {
      beta: {
        agents: {
          sessions: {
            artifacts: {
              list: async () => ({
                data: [
                  {
                    id: "clip",
                    session_id: "session",
                    turn_id: "turn",
                    path,
                    size_bytes: clip.length,
                  },
                ],
              }),
            },
          },
        },
      },
    },
    artifactFile: async () => {
      reads++;
      return clip;
    },
  });
  await retainNativeArtifacts(store, run, provider, "turn", []);
  assert.equal(reads, 1);
  const updated = await store.get("finding", finding.id);
  assert.equal(updated.evidenceIds.length, 2);
  await retainNativeArtifacts(
    store,
    await store.get("run", run.id),
    provider,
    "turn",
    [],
  );
  assert.equal(reads, 1);
  receipts.push(
    "Recording retained in private storage, linked to the correct finding, and retained idempotently.",
  );
  let feed = await (
    await api("/findings/search", "POST", {
      actionableOnly: true,
      feedStatus: "needs_review",
    })
  ).json();
  const unreadStart = await (
    await api("/findings/search", "POST", { unreadOnly: true })
  ).json();
  assert.equal(unreadStart.total, 1);
  assert.equal(feed.items[0].hasRecording, true);
  assert.equal(feed.items[0].readAt, undefined);
  assert.equal("readBy" in feed.items[0], false);
  const detail = await (
    await api(`/findings/${finding.id}/reproduction`)
  ).json();
  assert(detail.recordingUrl);
  assert(!JSON.stringify(detail).includes(clip.toString("base64")));
  assert(
    !JSON.stringify(
      evidenceText(await store.get("evidence", updated.evidenceIds[1]!)),
    ).includes(clip.toString("base64")),
  );
  const rangeResponse = await hostedAPI(
    new Request(
      `https://lux.example.test/api/findings/${finding.id}/recording`,
      { headers: { Range: "bytes=10-29" } },
    ),
    owner,
    undefined,
    store,
  );
  assert.equal(rangeResponse.status, 206);
  assert.equal((await rangeResponse.arrayBuffer()).byteLength, 20);
  assert.equal(
    rangeResponse.headers.get("Content-Range"),
    `bytes 10-29/${clip.length}`,
  );
  receipts.push(
    "Recording hydration exceeds the old 256 KB cap; private byte-range playback and metadata-only reproduction responses work.",
  );
  const invalidRange = await hostedAPI(
    new Request(
      `https://lux.example.test/api/findings/${finding.id}/recording`,
      { headers: { Range: "bytes=99999999-" } },
    ),
    owner,
    undefined,
    store,
  );
  assert.equal(invalidRange.status, 416);
  const mediaTool = await callCustomerTool(
    "lux_get_findings_by_id_recording",
    { id: finding.id },
    { id: "fixture", owner, scopes: ["read"] },
    undefined,
    (req, _owner, a) => hostedAPI(req, _owner, a, store),
  );
  assert.equal(mediaTool.content[0]?.type, "resource_link");
  const foreign = "clerk:user_foreign";
  await assert.rejects(
    hostedAPI(
      new Request(
        `https://lux.example.test/api/findings/${finding.id}/recording`,
      ),
      foreign,
      undefined,
      new PostgresStore(foreign, isolated),
    ),
    (error: any) => [403, 404].includes(error.status),
  );
  receipts.push(
    "Invalid byte ranges fail safely; unrelated accounts cannot access the recording; MCP returns a private media resource without binary text.",
  );
  const first = await (
    await api(`/findings/${finding.id}/read`, "PUT", {})
  ).json();
  assert(first.readAt);
  assert.equal(
    (await (await api(`/findings/${finding.id}/read`, "PUT", {})).json())
      .readAt,
    first.readAt,
  );
  feed = await (
    await api("/findings/search", "POST", { actionableOnly: true })
  ).json();
  assert.equal(feed.items[0].readAt, first.readAt);
  assert.equal((await store.get("finding", finding.id)).queueState, undefined);
  assert.equal(
    (await (await api("/findings/search", "POST", { unreadOnly: true })).json())
      .total,
    0,
  );
  const secondReader = "user_teammate";
  await store.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'teammate@example.test','member')",
    [owner, secondReader],
  );
  assert.equal(
    (
      await (
        await api(
          "/findings/search",
          "POST",
          { unreadOnly: true, workspaceOwner: owner },
          secondReader,
        )
      ).json()
    ).total,
    1,
  );
  await Promise.all([
    api(`/findings/${finding.id}/read`, "PUT", {}, secondReader),
    api(`/findings/${finding.id}/read`, "PUT", {}),
  ]);
  const saved = await store.get("finding", finding.id);
  assert(saved.readBy?.[secondReader]);
  assert.equal(saved.readBy?.[reader], first.readAt);
  receipts.push(
    "Per-user reads persist, concurrent readers do not overwrite one another, repeated reads preserve first-read time, and review state remains unchanged.",
  );
  const access = { id: "fixture", owner, scopes: ["read", "write"] };
  const tool = await callCustomerTool(
    "lux_put_findings_by_id_read",
    { id: finding.id, body: {} },
    access,
    undefined,
    (req, _owner, a) => hostedAPI(req, _owner, a, store),
  );
  assert.equal(tool.isError, false);
  receipts.push(
    "The generated customer MCP read-state tool uses the same hosted handler.",
  );
  await store.update("finding", finding.id, { queueState: "invalid" });
  feed = await (
    await api("/findings/search", "POST", {
      actionableOnly: true,
      feedStatus: "reviewed",
    })
  ).json();
  assert.equal(feed.total, 1);
  feed = await (
    await api("/findings/search", "POST", {
      actionableOnly: true,
      feedStatus: "needs_review",
    })
  ).json();
  assert.equal(feed.total, 0);
  await store.update("run", run.id, {
    completedAt: new Date(Date.now() - 40 * 86400000).toISOString(),
  });
  const expired = await (
    await api(`/findings/${finding.id}/reproduction`)
  ).json();
  assert.equal(expired.expired, true);
  receipts.push(
    "Reviewed filters use workflow state; expired evidence has an explicit fallback.",
  );
  const siteFindings: { id: string; projectId: string; origin: string }[] = [];
  for (const origin of [
    "https://www.store.example",
    "http://store.example",
    "https://api.store.example",
    "https://docs.store.example",
    "https://store.example:8443",
    "https://www.store.example:8443",
    "https://store.example.evil.test",
  ]) {
    const target = await store.insert(
      "project",
      projectSchema.parse({ origin }),
    );
    const item = await store.insert("finding", {
      ...finding,
      projectId: target.id,
      title: `Site filter ${origin}`,
      fingerprint: `site-${origin}`,
    });
    siteFindings.push({ id: item.id, projectId: target.id, origin });
  }
  const siteQuery = { site: "store.example", pageSize: 1, includeClosed: true };
  const ids: string[] = [];
  for (let page = 1; page <= 3; page++) {
    const response = await api("/findings/search", "POST", {
      ...siteQuery,
      page,
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.total, 3);
    assert.equal(result.items.length, 1);
    ids.push(result.items[0].id);
  }
  assert.deepEqual(
    new Set(ids),
    new Set([finding.id, ...siteFindings.slice(0, 2).map((f) => f.id)]),
  );
  for (const site of [
    "api.store.example",
    "docs.store.example",
    "store.example:8443",
    "missing.example",
  ]) {
    const result = await (
      await api("/findings/search", "POST", { site, includeClosed: true })
    ).json();
    const expected = siteFindings.filter(
      (f) => new URL(f.origin).host.replace(/^www\./, "") === site,
    );
    assert.deepEqual(
      new Set(result.items.map((f: any) => f.id)),
      new Set(expected.map((f) => f.id)),
    );
    assert.equal(result.total, expected.length);
  }
  const exactProject = await (
    await api("/findings/search", "POST", {
      ...siteQuery,
      projectId: project.id,
    })
  ).json();
  assert.deepEqual(
    exactProject.items.map((f: any) => f.id),
    [finding.id],
  );
  const siteTool = await callCustomerTool(
    "lux_post_findings_search",
    { body: { site: "WWW.Store.Example", includeClosed: true } },
    access,
    undefined,
    (req, _owner, a) => hostedAPI(req, _owner, a, store),
  );
  assert.equal(siteTool.isError, false);
  assert.equal(JSON.parse(siteTool.content[0]!.text!).result.total, 3);
  const foreignSite = await hostedAPI(
    new Request("https://lux.example.test/api/findings/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ site: "store.example", includeClosed: true }),
    }),
    foreign,
    { ...access, owner: foreign },
    new PostgresStore(foreign, isolated),
  );
  assert.equal((await foreignSite.json()).total, 0);
  receipts.push(
    "Site filters combine www and bare hosts across protocols and pages, preserve subdomains and ports, intersect project filters, and share the API/MCP contract without crossing workspaces.",
  );

  // Production API + PostgreSQL lifecycle: no opt-in spending, reviewed manual
  // starts, stale revisions, concurrent cron admission, no chaining or reset.
  Object.assign(process.env, {
    DATABASE_URL: scoped.href,
    LUX_RUNTIME: "hosted",
    LUX_TEST_TRANSPORT: "1",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
    CLERK_WEBHOOK_SIGNING_SECRET: "fixture",
    CRON_SECRET: "fixture",
  });
  const verificationProject = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://verification.example.test" }),
  );
  const verificationAgent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: verificationProject.id,
      mode: "vanilla",
      maxMinutes: 60,
      maxCostCents: 20000,
    }),
  );
  const verificationSource = await store.insert("run", {
    ...run,
    id: undefined,
    agentId: verificationAgent.id,
    snapshot: { project: verificationProject, agent: verificationAgent },
    execution: "openai_hosted",
  } as any);
  const makeReport = async (title: string) =>
    (
      await saveAutonomousFindings(
        store,
        verificationSource,
        JSON.stringify({
          findings: [
            {
              title,
              surface: verificationProject.origin,
              severity: "low",
              impact: "Customers cannot download their exported file.",
              expected: "File downloads.",
              actual: "HTTP 500.",
              steps: "Click Download.",
              suggestedFix: "Return the stored file.",
              evidence: "The download request returned 500.",
            },
          ],
          blockers: [],
        }),
        [],
      )
    )[0]!;
  const manualFinding = await makeReport("Download returns 500");
  assert.equal(await enqueueAutomaticVerification(store), 0);
  const reviewResponse = await api(`/findings/${manualFinding.id}/verify-fix`);
  assert.equal(reviewResponse.status, 200);
  const review = await reviewResponse.json();
  assert.equal(review.maxCostCents, 25);
  assert.equal(review.maxMinutes, 60);
  await api("/account/launch-defaults", "PATCH", {
    verificationMaxMinutes: 20,
  });
  assert.equal(
    (await (await api(`/findings/${manualFinding.id}/verify-fix`)).json())
      .maxMinutes,
    20,
  );
  await api(`/agents/${verificationAgent.id}/verification-defaults`, "PUT", {
    maxMinutes: 12,
  });
  assert.equal(
    (await (await api(`/findings/${manualFinding.id}/verify-fix`)).json())
      .maxMinutes,
    12,
  );
  const oneCheckReview = await (
    await api(`/findings/${manualFinding.id}/verify-fix?maxMinutes=8`)
  ).json();
  assert.equal(oneCheckReview.maxMinutes, 8);
  await assert.rejects(
    api(`/findings/${manualFinding.id}/verify-fix?maxMinutes=0`),
  );
  await assert.rejects(
    api(`/agents/${verificationAgent.id}/verification-defaults`, "PUT", {
      maxMinutes: 1441,
    }),
  );
  await api(`/agents/${verificationAgent.id}/verification-defaults`, "PUT", {
    maxMinutes: null,
  });
  assert.equal(
    (
      await (
        await api(`/agents/${verificationAgent.id}/verification-defaults`)
      ).json()
    ).effectiveMaxMinutes,
    20,
  );
  assert.equal(
    (await store.list("run")).filter((r) => r.nativeCheck).length,
    0,
  );
  const runAccess = { ...access, scopes: ["read", "write", "run"] };
  const settingsTool = await callCustomerTool(
    "lux_put_projects_by_id_verification",
    {
      id: verificationProject.id,
      body: { enabled: true, maxCostCents: 20, totalBudgetCents: 20 },
    },
    runAccess,
    undefined,
    (req, _owner, a) => hostedAPI(req, _owner, a, store),
  );
  assert.equal(settingsTool.isError, false);
  await assert.rejects(
    api(`/findings/${manualFinding.id}/verify-fix`, "POST", {
      revision: review.revision,
    }),
    /changed/,
  );
  const freshReview = await (
    await api(`/findings/${manualFinding.id}/verify-fix?maxMinutes=8`)
  ).json();
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("sk-test-verification-only", `${owner}:openai`)],
  );
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  let allowModelAccess = true;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.url);
    if (!allowModelAccess)
      return Response.json(
        {
          error: {
            message: "Model access unavailable.",
            type: "permission_error",
          },
        },
        { status: 403 },
      );
    if (request.url.startsWith("https://api.openai.com/v1/models/"))
      return Response.json({ id: verificationAgent.model || "gpt-6.2-sol" });
    throw new Error(
      "Unexpected provider access in admission test: " + request.url,
    );
  };
  try {
    const manual = await (
      await api(`/findings/${manualFinding.id}/verify-fix`, "POST", {
        revision: freshReview.revision,
        maxMinutes: freshReview.maxMinutes,
      })
    ).json();
    assert(manual.nativeCheck);
    assert.equal(manual.snapshot.agent.maxMinutes, 8);
    assert.equal(manual.snapshot.agent.maxCostCents, 20);
    assert.equal(manual.snapshot.agent.maxActions, 50);
    await api("/account/launch-defaults", "PATCH", {
      verificationMaxMinutes: 35,
    });
    assert.equal(
      (await store.get("run", manual.id)).snapshot.agent.maxMinutes,
      8,
    );
    await api("/account/launch-defaults", "PATCH", {
      verificationMaxMinutes: 20,
    });
    await store.update("run", manual.id, { state: "completed" });
    const automaticFinding = await makeReport(
      "Another file download returns 500",
    );
    const admitted = await Promise.all([
      enqueueAutomaticVerification(store),
      enqueueAutomaticVerification(store),
    ]);
    assert.equal(
      admitted.reduce<number>((sum, n) => sum + n, 0),
      1,
    );
    const checks = (await store.list("run")).filter(
      (r) => r.nativeCheck?.findingId === automaticFinding.id,
    );
    assert.equal(checks.length, 1);
    const automatic = checks[0]!;
    assert.equal(automatic.snapshot.agent.maxCostCents, 20);
    assert.equal(automatic.snapshot.agent.maxMinutes, 20);
    const budget = await (
      await api(`/projects/${verificationProject.id}/verification`)
    ).json();
    assert.equal(budget.reservedCents, 20);
    assert.equal(budget.remainingCents, 0);
    await saveNativeCheck(
      store,
      automatic,
      JSON.stringify({
        status: "still_failing",
        expected: automatic.nativeCheck!.expected,
        actual: "HTTP 500.",
        steps: "Click Download.",
        evidence: "The request returns 500 again.",
        blockers: [],
      }),
      [],
    );
    await store.update("run", automatic.id, { state: "completed" });
    const verifiedQueue = await (
      await api("/findings/search", "POST", {
        projectId: verificationProject.id,
      })
    ).json();
    assert.equal(
      verifiedQueue.items.find((f: any) => f.id === automaticFinding.id)
        .verificationStatus,
      "verified",
    );
    await makeReport("Third file download fails");
    assert.equal(
      await enqueueAutomaticVerification(store),
      0,
      "Exhaustion does not create another run.",
    );
    await api(`/projects/${verificationProject.id}/verification`, "PUT", {
      enabled: false,
      maxCostCents: 20,
      totalBudgetCents: 20,
    });
    await api(`/projects/${verificationProject.id}/verification`, "PUT", {
      enabled: true,
      maxCostCents: 20,
      totalBudgetCents: 20,
    });
    assert.equal(
      (
        await (
          await api(`/projects/${verificationProject.id}/verification`)
        ).json()
      ).reservedCents,
      20,
    );
    assert.equal(await enqueueAutomaticVerification(store), 0);
    await api(`/projects/${verificationProject.id}/verification`, "PUT", {
      enabled: true,
      maxCostCents: 20,
      totalBudgetCents: 60,
    });
    const workflow = await (await api("/findings/workflow")).json();
    await api("/findings/workflow", "PUT", {
      states: [
        ...workflow.states,
        { key: "dismissed", name: "Dismissed", category: "canceled" },
      ],
    });
    const dismissed = await makeReport("Dismissed download problem");
    await store.update("finding", dismissed.id, { queueState: "dismissed" });
    assert.equal(
      await enqueueAutomaticVerification(store),
      0,
      "Custom canceled states must not spend verification money.",
    );
    const failedAdmission = await makeReport(
      "Unavailable model download problem",
    );
    allowModelAccess = false;
    const runsBeforeFailure = (await store.list("run")).length;
    assert.equal(await enqueueAutomaticVerification(store), 0);
    assert(
      (await store.get("finding", failedAdmission.id))
        .verificationAutoAttemptedAt,
    );
    assert.equal(
      (
        await (
          await api(`/projects/${verificationProject.id}/verification`)
        ).json()
      ).reservedCents,
      20,
      "Failed admission rolls back budget reservations.",
    );
    assert.equal((await store.list("run")).length, runsBeforeFailure);
    const eventsBeforeRetry = (
      await store.forRun("event", verificationSource.id)
    ).length;
    assert.equal(await enqueueAutomaticVerification(store), 0);
    assert.equal(
      (await store.forRun("event", verificationSource.id)).length,
      eventsBeforeRetry,
      "Failed admission is not retried every cron tick.",
    );
    assert(
      requests.every((url) => url.includes("/models/")),
      "Admission creates no paid provider sessions.",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  receipts.push(
    "Verification defaults to on demand; GET is free, changed reviews reject starts, API/MCP share settings, concurrent dispatch admits exactly one bounded check, completed reproduction exposes Verified, budget exhaustion and toggling never create more checks.",
  );
  await mkdir("test-results/fix-feed-api", { recursive: true });
  await writeFile(
    "test-results/fix-feed-api/receipt.json",
    JSON.stringify({ passed: true, receipts }, null, 2),
  );
  console.log(receipts.join("\n"));
} finally {
  await isolated.end();
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
  await new Promise<void>((r) => s3.close(() => r()));
}
