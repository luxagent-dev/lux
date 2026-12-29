import { sendableDeliveries } from "../src/outgoing-webhook.ts";
import { processRunDataDeletions } from "../src/run-data-deletions.ts";
import { seal } from "../src/secrets.ts";
// Failures: a privacy setting corrupts IDs or live image delivery, retained
// binary bytes or email text bypass redaction, an export crosses ownership,
// deletion reports success without storage/provider confirmation, or a late
// writer recreates purged records. Unknown deletion outcomes must stay visible.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { PostgresStore } from "../src/postgres.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import {
  captureSessionTrace,
  saveTrace,
  spanId,
  traceStep,
} from "../src/traces.ts";
import { describeTrace } from "../web/trace-model.ts";
const f = await enterpriseFixture("data-controls");
const storage = await enterpriseStorage();
const user = `user_data_${randomUUID().replaceAll("-", "")}`;
try {
  const owner = (
    await f.call(user, "/workspaces", "POST", { name: "Data controls" })
  ).data.owner;
  const call = (path: string, method = "GET", body?: unknown) =>
    f.call(user, path, method, body, owner);
  const settings = await call("/workspace/data");
  assert.equal(settings.status, 200);
  const { revision, ...initial } = settings.data;
  assert.equal(
    (
      await call("/workspace/data", "PUT", {
        ...initial,
        evidenceDays: 7,
        retainScreenshots: false,
        retainRecordings: false,
        retainGeneratedFiles: false,
        redactEmails: true,
        expectedRevision: revision,
      })
    ).status,
    200,
  );
  assert.equal((await call("/account")).data.evidenceRetention.days, 7);
  const project = (
    await call("/projects", "POST", {
      name: "Staging",
      origin: "https://example.test",
    })
  ).data;
  const agent = (
    await call("/agents", "POST", {
      projectId: project.id,
      model: "gpt-6.2-sol",
    })
  ).data;
  const store = new PostgresStore(owner, f.pool);
  assert.equal(await store.shouldRedactTraceEmails(), true);
  const run = await new Runner(store).startRun(agent.id);
  const outsider = `user_outside_${randomUUID().replaceAll("-", "")}`;
  const otherOwner = (
    await f.call(outsider, "/workspaces", "POST", { name: "Other company" })
  ).data.owner;
  assert.equal(
    (
      await f.call(
        outsider,
        `/runs/${run.id}/export?format=ndjson`,
        "GET",
        undefined,
        otherOwner,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await f.call(
        outsider,
        "/workspace/data/deletions",
        "POST",
        { runId: run.id },
        otherOwner,
      )
    ).status,
    404,
  );
  const capture = await store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "browser",
    action: { method: "GET" },
    observation: {
      body: "Contact someone@example.test for help",
      screenshot: {
        mediaType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P8z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      },
    },
    contextId: "offline",
  });
  const saved = (await call(`/evidence/${capture.id}`)).data;
  assert(!JSON.stringify(saved).includes("someone@example.test"));
  assert(!JSON.stringify(saved).includes("iVBORw0KGgo"));
  assert(saved.attachmentsOmitted.includes("screenshot"));
  const api = new Runner(store).api;
  await api.result(
    "sess_offline",
    {
      type: "function_call",
      call_id: "call_offline",
      name: "browser",
      arguments: "{}",
    } as Parameters<AgentsAPI["result"]>[1],
    {
      success: true,
      output: "Saved textual observation",
      imageEvidenceIds: [capture.id],
    },
  );
  assert(
    storage.state.providerEvents.length > 0,
    "The waiting model receives its text result without a withheld image.",
  );
  const broken = new AgentsAPI("offline");
  broken.readImage = async () => undefined;
  await assert.rejects(() =>
    broken.result(
      "sess_offline",
      {
        type: "function_call",
        call_id: "broken",
        name: "browser",
        arguments: "{}",
      } as Parameters<AgentsAPI["result"]>[1],
      {
        success: true,
        output: "invalid evidence",
        imageEvidenceIds: [randomUUID()],
      },
    ),
  );

  let cursor: string | undefined;
  const exported: string[] = [];
  for (let page = 0; page < 10; page++) {
    const response = await call(
      `/runs/${run.id}/export?format=ndjson&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
    );
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const body =
      typeof response.data === "string"
        ? response.data
        : JSON.stringify(response.data);
    for (const line of body.trim().split("\n").filter(Boolean))
      exported.push(JSON.parse(line).data.id);
    cursor = response.response.headers.get("x-lux-next-cursor") || undefined;
    if (!cursor) break;
  }
  assert(exported.includes(run.id) && exported.includes(capture.id));
  assert.equal(new Set(exported).size, exported.length);
  // The deletion journey uses a finished run and an offline provider session.
  await store.update("run", run.id, { state: "stopping" });
  await store.update("run", run.id, {
    state: "stopped",
    completedAt: new Date().toISOString(),
  });
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("offline-" + randomUUID(), `${owner}:openai`)],
  );
  await f.pool.query(
    "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES('sess_data_deletion',$1,$2,true)",
    [run.id, owner],
  );
  const imported = await store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "mcp",
    action: {
      args: {
        data: "fixture@example.test",
        sha256: { owner: "fixture@example.test" },
        mediaType: ["fixture@example.test", "text/plain"],
      },
    },
    observation: {
      body: "Second saved observation",
      details: { data: "fixture@example.test" },
    },
    contextId: "offline-mcp",
  });
  const retained = await store.get("evidence", imported.id);
  assert.deepEqual(retained.action.args, {
    data: "[redacted]",
    sha256: { owner: "[redacted]" },
    mediaType: ["[redacted]", "text/plain"],
  });
  assert.deepEqual(retained.observation.details, { data: "[redacted]" });
  const findingId = randomUUID();
  await f.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [
      owner,
      findingId,
      {
        id: findingId,
        runId: run.id,
        projectId: project.id,
        createdAt: new Date().toISOString(),
      },
    ],
  );
  await f.pool.query(
    "INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state) VALUES($1,$2,'https://example.atlassian.net','FW','uncertain')",
    [owner, findingId],
  );
  const webhookId = randomUUID();
  const deliveryId = randomUUID();
  await f.pool.query(
    "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','fixture')",
    [webhookId, owner],
  );
  await f.pool.query(
    `INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,event_type,event_key,event_payload)
     VALUES($1,$2,$3,'finding.not_reproduced',$4,$5)`,
    [
      deliveryId,
      owner,
      webhookId,
      findingId,
      { findingId, run: { id: randomUUID() } },
    ],
  );
  const canSend = async () =>
    (
      await f.pool.query(`SELECT d.id FROM ${sendableDeliveries} AND d.id=$1`, [
        deliveryId,
      ])
    ).rowCount;
  assert.equal(await canSend(), 1);
  const created = await call("/workspace/data/deletions", "POST", {
    runId: run.id,
    reason: "Disposable end-to-end erasure",
  });
  assert.equal(created.status, 202, JSON.stringify(created.data));
  assert.equal(await canSend(), 0);
  const id = created.data.id;
  assert.equal(
    (await call("/workspace/data/deletions", "POST", { runId: run.id })).data
      .id,
    id,
  );
  const job = async () => (await call(`/workspace/data/deletions/${id}`)).data;
  const retry = () => call(`/workspace/data/deletions/${id}/retry`, "POST", {});
  storage.state.rejectDelete = true;
  for (let step = 0; step < 5; step++) {
    await processRunDataDeletions(1, Date.now() + 3000);
    const current = await job();
    if (current.lastError) break;
  }
  const partial = await job();
  assert.notEqual(partial.state, "complete");
  assert.equal(
    partial.artifactsDeleted,
    1,
    "Confirmed partial storage progress must survive a rejected object.",
  );
  storage.state.rejectDelete = false;
  storage.state.providerStatus = 503;
  await retry();
  for (let step = 0; step < 8; step++) {
    await processRunDataDeletions(1, Date.now() + 3000);
    if ((await job()).lastError) break;
  }
  assert.notEqual(
    (await job()).state,
    "complete",
    "A provider failure cannot become successful deletion.",
  );
  for (let attempt = 0; attempt < 5; attempt++) {
    await f.pool.query(
      "UPDATE lux_run_data_deletions SET next_attempt_at=now() WHERE id=$1",
      [id],
    );
    await processRunDataDeletions(1, Date.now() + 3000);
    if ((await job()).state === "blocked") break;
  }
  assert.equal(
    (await job()).state,
    "blocked",
    "Five failures pause automatic retries.",
  );
  // Lux keeps its own pacing records beside evidence. They hold no customer data.
  assert.deepEqual(
    [...storage.objects.keys()].filter(
      (key) => !key.startsWith("evidence/__operations__/"),
    ),
    [],
    "Every evidence object for the run is deleted.",
  );
  await assert.rejects(
    () =>
      store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "late",
        action: {},
        observation: { body: "Too late" },
        contextId: "offline",
      }),
    /being deleted/,
  );
  storage.state.providerStatus = 200;
  await retry();
  for (let step = 0; step < 100; step++) {
    await processRunDataDeletions(1, Date.now() + 3000);
    const current = await job();
    f.receipts.push({
      stage: "data-deletion",
      step,
      state: current.state,
      phase: current.phase,
      artifactsDeleted: current.artifactsDeleted,
      providerConfirmed: current.providerConfirmed,
    });
    if (current.state === "complete") break;
    assert.notEqual(current.state, "blocked", JSON.stringify(current));
  }
  const complete = await job();
  assert.equal(complete.state, "complete", JSON.stringify(complete));
  assert.equal(complete.providerConfirmed, 1);
  assert.equal(
    (
      await f.pool.query("SELECT id FROM lux_webhook_deliveries WHERE id=$1", [
        deliveryId,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await f.pool.query(
        "SELECT 1 FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2",
        [owner, findingId],
      )
    ).rowCount,
    0,
  );
  assert.equal((await call(`/runs/${run.id}`)).status, 404);
  assert.equal(
    storage.state.providerDeletes,
    6,
    "Five failed and one confirmed provider delete; no duplicate resource creation.",
  );
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND (id=$2 OR data->>'runId'=$2::text)",
        [owner, run.id],
      )
    ).rows[0].n,
    0,
  );
  console.log(
    "Confirmed storage and provider erasure, visible partial failures, retry, and late-write protection passed.",
  );
  console.log(
    "Workspace retention, text redaction, omitted media, and live tool delivery passed.",
  );
  const traceRun = await new Runner(store).startRun(agent.id);
  // Read back the uploaded bodies, including a decorator in a later part.
  for (const padding of ["", " ".repeat(30000)]) {
    const code = `import pytest\n@pytest.fixture\n${padding}\n@app.route`;
    const trace = traceStep(traceRun, `code:${padding.length}`, {
      type: "message",
      name: "Message",
      timing: "observed",
      status: "completed",
    });
    const saved = await saveTrace(store, traceRun, trace, {
      content: [{ text: `${code}\nuser@example.test` }],
    });
    const loaded = await store.get("evidence", saved.id);
    assert.equal(loaded.trace?.parts?.length ?? 0, padding ? 1 : 0);
    assert.equal(describeTrace(loaded).output, `${code}\n[redacted]`);
  }
  for (const redactEmails of [false, true]) {
    const settings = await call("/workspace/data", "PUT", {
      ...initial,
      redactEmails,
      expectedRevision: (await call("/workspace/data")).data.revision,
    });
    assert.equal(settings.status, 200);
    await checkTraceSaves(store, traceRun, redactEmails);
  }
  console.log("Single and batched trace saves followed the workspace setting.");
} finally {
  await storage.close();
  await f.close();
}

async function checkTraceSaves(
  store: PostgresStore,
  run: Awaited<ReturnType<Runner["startRun"]>>,
  enabled: boolean,
) {
  const address = "reader@example.test";
  const expected = enabled ? "[redacted]" : address;
  const fields = {
    [address]: "first",
    "writer@example.test": "second",
    "[redacted]": "original",
    "[redacted] 2": "reserved",
  };
  const retained = enabled
    ? {
        "[redacted]": "original",
        "[redacted] 2": "reserved",
        "[redacted] 3": "first",
        "[redacted] 4": "second",
      }
    : fields;
  const bytes = Buffer.from(address);
  const file = {
    name: "note.txt",
    size: bytes.length,
    data: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const sessionId = `session-${enabled}`;
  const trace = traceStep(run, `tool:${sessionId}:${address}`, {
    type: "tool",
    name: `Send to ${address}`,
    preview: `For ${address} only`,
    status: "completed",
    timing: "observed",
    parentId: spanId(sessionId),
    sessionId,
    callId: address,
  });
  const single = await store.insert("evidence", {
    runId: run.id,
    phase: run.phase,
    kind: "mcp",
    trace,
    action: { args: [fields] },
    observation: { details: { fields }, file },
    contextId: run.id,
  });

  const prefix = "x".repeat(489) + " ";
  const messages = [
    "Before",
    `For ${address} only`,
    `${prefix}long-address@example.test after`,
    "After",
  ];
  // A standalone save can also shorten a preview. The body is independent
  // of the display text and must still reassemble with the same checksum.
  const payload = { note: "x".repeat(31000) };
  const source = `standalone:${sessionId}`;
  const standalone = await saveTrace(
    store,
    run,
    { ...trace, source, spanId: spanId(source), preview: messages[2] },
    payload,
  );
  const api = new AgentsAPI("offline");
  api.client = api.client.withOptions({
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      assert(path.endsWith("/items") || path.endsWith("/turns"));
      const data = path.endsWith("/items")
        ? messages.map((text, index) => ({
            id: `message-${index}`,
            turn_id: "turn",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text }],
          }))
        : [];
      return Response.json({ data, has_more: false });
    },
  });
  const complete = await captureSessionTrace(store, run, api, {
    id: sessionId,
    status: "idle",
    created_at: 1,
    required_actions: [],
    usage: null,
    error: null,
    metadata: {},
    agent: {
      id: "offline",
      model: "gpt-6.2-sol",
      instructions: null,
    },
  });
  assert(complete);
  // The trace viewer searches the database summary before loading details.
  const rows = (await store.forRun("evidence", run.id, false)).filter(
    (row) => row.trace?.sessionId === sessionId,
  );
  const batch = rows.filter((row) => row.trace?.itemId);
  const outputs = enabled
    ? ["Before", "For [redacted] only", `${prefix}[redacted] after`, "After"]
    : messages;
  const previews = outputs.map((text) => text.slice(0, 500));
  assert.deepEqual(
    batch.map((row) => row.trace?.preview),
    previews,
  );
  for (const [index, row] of batch.entries()) {
    assert.equal(row.trace?.source, `item:${sessionId}:message-${index}`);
    assert.equal(describeTrace(row).preview, previews[index]);
    const detail = await store.get("evidence", row.id);
    assert.deepEqual(detail.trace, row.trace);
    assert.equal(describeTrace(detail).output, outputs[index]);
  }
  const detail = await store.get("evidence", single.id);
  assert.deepEqual(detail.trace, {
    ...trace,
    name: `Send to ${expected}`,
    preview: `For ${expected} only`,
  });
  assert.deepEqual(
    rows.find((row) => row.id === single.id)?.trace,
    detail.trace,
  );
  assert.deepEqual(detail.action.args, [retained]);
  assert.deepEqual(detail.observation.details, { fields: retained });
  assert.deepEqual(detail.observation.file, file);
  const saved = await store.get("evidence", standalone.id);
  assert.equal(saved.trace?.preview, previews[2]);
  assert.equal(saved.trace?.name, `Send to ${expected}`);
  assert.equal(saved.action.action, saved.trace?.name);
  assert.equal(saved.observation.body, JSON.stringify(payload));
  assert.equal(
    saved.trace?.payloadHash,
    createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  );
  assert.equal(saved.trace?.parts?.length, 1);
  const part = await store.get("evidence", saved.trace.parts[0]!);
  assert.equal(part.trace?.fragmentOf, spanId(source));
  assert.equal(part.trace?.parentId, spanId(source));
}
