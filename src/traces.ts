import { openApiCredential } from "./api-credentials.ts";
import type { PostgresStore } from "./postgres.ts";
import { unseal } from "./secrets.ts";
import { APIError, APIConnectionTimeoutError } from "openai";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { ensure, redact, traceStepSchema } from "./domain.ts";
import type { Evidence, Run, TraceStep } from "./domain.ts";
import type { Storage } from "./storage.ts";
import type { AgentsAPI } from "./provider.ts";
import { redactRecord } from "./finding-report.ts";
import { evidenceEmailPattern } from "./workspace-data.ts";

export const traceContext = new AsyncLocalStorage<TraceStep>();
// Browser callbacks run outside the tool's async context. Capture this value
// when each request starts, before the next tool can replace it.
export const activeTrace = new Map<string, TraceStep>();
export const spanId = (source: string) =>
  createHash("sha256").update(source).digest("hex").slice(0, 16);
export function traceStep(
  run: Pick<Run, "id">,
  source: string,
  step: Omit<TraceStep, "source" | "traceId" | "spanId"> & { spanId?: string },
): TraceStep {
  return traceStepSchema.parse({
    source,
    traceId: run.id.replaceAll("-", ""),
    spanId: spanId(source),
    ...("sessionAttempt" in run && typeof run.sessionAttempt === "string"
      ? { attemptId: run.sessionAttempt }
      : {}),
    ...step,
  });
}

// Keep text limits explicit and redact before shortening. Encrypted content and
// inline images are not readable trace data and must not enter customer storage.
function publicContent(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(publicContent).filter((item) => item !== undefined);
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  // OTLP attributes encode field names as key/value pairs rather than object
  // properties. Apply the same credential boundary before saving the export.
  if (
    typeof object.key === "string" &&
    /(?:^|[._-])(?:authorization|cookie|password|secret|token|api_key|access_token|refresh_token|encrypted_content|image_url|image_base64)(?:$|[._-])/i.test(
      object.key,
    )
  )
    return { key: object.key, value: { stringValue: "[redacted]" } };
  if (object.type === "encrypted_content" || object.type === "input_image")
    return { type: object.type, omitted: true };
  return Object.fromEntries(
    Object.entries(object)
      .filter(
        ([key]) =>
          !["encrypted_content", "image_url", "image_base64"].includes(key),
      )
      .map(([key, item]) => [key, publicContent(item)]),
  );
}

// Match decoded text so JSON escapes such as \n and \t stay intact.
function redactTraceEmails(value: unknown): unknown {
  if (typeof value === "string")
    return value.replace(evidenceEmailPattern, "[redacted]");
  if (Array.isArray(value)) return value.map(redactTraceEmails);
  if (!value || typeof value !== "object") return value;

  // Addresses can also be field names. Keep every value if names collide.
  const fields = new Map<string, unknown>();
  let suffix = 2;
  for (const [key, item] of Object.entries(value)) {
    const masked = key.replace(evidenceEmailPattern, "[redacted]");
    let name = masked;
    while (name !== key && (Object.hasOwn(value, name) || fields.has(name)))
      name = `${masked} ${suffix++}`;
    fields.set(name, redactTraceEmails(item));
  }
  return Object.fromEntries(fields);
}

async function traceBody(store: Storage, payload: unknown, secrets: string[]) {
  const safe = redactRecord({ value: publicContent(payload) }, secrets).value;
  if (
    safe &&
    typeof safe === "object" &&
    payload &&
    typeof payload === "object" &&
    "usage" in payload &&
    payload.usage &&
    typeof payload.usage === "object"
  ) {
    const usage = payload.usage as Record<string, unknown>;
    (safe as Record<string, unknown>).usage = Object.fromEntries(
      ["input_tokens", "output_tokens", "total_tokens"]
        .filter(
          (key) => Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0,
        )
        .map((key) => [key, usage[key]]),
    );
  }
  const serialized = JSON.stringify(safe);
  checkTraceSize(serialized);
  // An address can cross a part boundary. Split and hash the retained text.
  if (!serialized.includes("@") || !(await store.shouldRedactTraceEmails()))
    return serialized;
  // Retention also checks raw worker evidence. An escape next to a decorator
  // can look like an address (\n@pytest.fixture). Escape that @ in the JSON
  // before splitting so even a part starting at the n stays intact.
  const body = JSON.stringify(redactTraceEmails(safe)).replace(
    /(\\(?:[bfnrt]|u[\da-f]{4}))@(?=[a-z\d.-])/gi,
    "$1\\u0040",
  );
  checkTraceSize(body);
  return body;
}
function checkTraceSize(body: string) {
  // Bound each object and each capture operation. An oversized item stops model
  // work with an explicit capture error; it is not silently discarded.
  ensure(
    body.length <= TRACE_PART * 64,
    "Trace item exceeds the private storage limit.",
    413,
  );
}
function traceEvidence(
  run: Run,
  trace: TraceStep,
  body: string,
  secrets: string[],
) {
  return {
    runId: run.id,
    phase: run.phase,
    kind: "trace",
    contextId: run.id,
    trace: traceStepSchema.parse({
      ...trace,
      name: redact(trace.name, secrets).slice(0, 200),
      ...(trace.preview
        ? { preview: redact(trace.preview, secrets).slice(0, 500) }
        : {}),
    }),
    action: { action: redact(trace.name, secrets).slice(0, 200) },
    observation: { body: body.slice(0, TRACE_PART) },
  };
}
const TRACE_PART = 30000;
export async function saveTrace(
  store: Storage,
  run: Run,
  trace: TraceStep,
  payload: unknown,
  secrets: string[] = [],
) {
  const body = await traceBody(store, payload, secrets);
  return saveTraceBody(store, run, trace, body, secrets);
}
async function saveTraceBody(
  store: Storage,
  run: Run,
  trace: TraceStep,
  body: string,
  secrets: string[],
  // Workers save one record at a time.
  together = false,
) {
  const steps: Parameters<Storage["insertTraces"]>[1] = [];
  for (let offset = TRACE_PART; offset < body.length; offset += TRACE_PART) {
    const source = `${trace.source}:part:${offset / TRACE_PART}`;
    steps.push({
      runId: run.id,
      phase: run.phase,
      kind: "trace",
      contextId: run.id,
      trace: traceStep(run, source, {
        type: "evidence",
        name: "Saved content part",
        status: "completed",
        timing: "observed",
        parentId: trace.spanId,
        fragmentOf: trace.spanId,
      }),
      action: { action: "Saved content part" },
      observation: { body: body.slice(offset, offset + TRACE_PART) },
    });
  }
  const parts: string[] = [];
  if (together && steps.length)
    parts.push(...(await store.insertTraces(run.id, steps)));
  else
    for (const step of steps)
      parts.push((await store.insert("evidence", step)).id);
  const complete = parts.length
    ? {
        ...trace,
        parts,
        payloadHash: createHash("sha256").update(body).digest("hex"),
      }
    : trace;
  return store.insert("evidence", traceEvidence(run, complete, body, secrets));
}

// Saves steps in batches. Steps stay in order, so the saved cursor never
// passes a step that is missing. Call flush before relying on the result.
const TRACE_BATCH = 50;
function traceBatch(store: Storage, run: Run, secrets: string[]) {
  let steps: ReturnType<typeof traceEvidence>[] = [];
  const flush = async () => {
    const batch = steps;
    steps = [];
    if (batch.length) await store.insertTraces(run.id, batch);
  };
  const save = async (trace: TraceStep, payload: unknown) => {
    const body = await traceBody(store, payload, secrets);
    if (body.length > TRACE_PART) {
      // Its parts are separate records that it refers to by ID.
      await flush();
      await saveTraceBody(store, run, trace, body, secrets, true);
      return;
    }
    steps.push(traceEvidence(run, trace, body, secrets));
    if (steps.length >= TRACE_BATCH) await flush();
  };
  return { save, flush };
}

function traceReadTimeout(error: unknown): null {
  // A bounded read can resume from the saved cursor. Storage failures still throw.
  if (error instanceof APIConnectionTimeoutError) return null;
  throw error;
}

export async function captureSessionTrace(
  store: Storage,
  run: Run,
  api: AgentsAPI,
  session: Awaited<ReturnType<AgentsAPI["retrieve"]>>,
  secrets: string[] = [],
) {
  return api.withTraceSnapshot(session.id, () =>
    captureTracePages(store, run, api, session, secrets),
  );
}

// A run on a private repository keeps what happened and when, and how much it
// used, but no commands, file contents or messages: they can hold its code.
function withoutCode(
  { preview: _preview, ...trace }: TraceStep,
  payload: unknown,
): [TraceStep, unknown] {
  const item = payload as { type?: unknown; status?: unknown; usage?: unknown };
  const type = typeof item?.type === "string" ? item.type : trace.type;
  return [
    {
      ...trace,
      name:
        trace.type === "tool"
          ? type.replaceAll("_", " ").slice(0, 60)
          : trace.name,
    },
    {
      type,
      status: trace.status,
      ...(item?.usage ? { usage: item.usage } : {}),
      note: "Lux does not save the contents of steps that read a private repository.",
    },
  ];
}

async function captureTracePages(
  store: Storage,
  run: Run,
  api: AgentsAPI,
  session: Awaited<ReturnType<AgentsAPI["retrieve"]>>,
  secrets: string[],
) {
  const batch = traceBatch(store, run, secrets);
  const save: typeof batch.save = run.investigation?.private
    ? (trace, payload) => batch.save(...withoutCode(trace, payload))
    : batch.save;
  let complete: boolean;
  try {
    complete = await readTracePages(store, run, api, session, secrets, save);
  } catch (error) {
    // Keep the steps read before the failure. The next check continues there.
    await batch.flush().catch(() => {});
    throw error;
  }
  await batch.flush();
  return complete;
}

async function readTracePages(
  store: Storage,
  run: Run,
  api: AgentsAPI,
  session: Awaited<ReturnType<AgentsAPI["retrieve"]>>,
  secrets: string[],
  save: ReturnType<typeof traceBatch>["save"],
) {
  const cursor = await store.traceCursor(run.id, session.id);
  const sessionSource = `session:${session.id}`;
  const sessionSpan = spanId(sessionSource);
  const now = Date.now();
  const statusSource = `${sessionSource}:${session.status}:${now}`;
  if (cursor.sessionStatus !== session.status)
    await save(
      traceStep(run, statusSource, {
        spanId: sessionSpan,
        parentId: spanId(`run:${run.id}`),
        type: "session",
        name: run.phase === "verify" ? "Verification session" : "Agent session",
        status: session.status,
        sessionId: session.id,
        startedAt: session.created_at
          ? Math.round(session.created_at * 1000)
          : now,
        timing: session.created_at ? "provider" : "observed",
      }),
      {
        status: session.status,
        observedAt: now,
        model: run.model,
        instructions: run.prompts?.[run.phase],
        task: run.snapshot.agent.task,
        usage: session.usage,
      },
    );

  // Each request is bounded. Later polls continue from the last saved item.
  // Stop at an unfinished item so that a later item cannot hide its final result.
  let after = cursor.itemAfter;
  let complete = false;
  const deadline = Date.now() + 8000;
  const readTurns = (turnAfter?: string | null) =>
    api
      .listTurns(
        session.id,
        {
          limit: 100,
          order: "asc",
          ...(turnAfter ? { after: turnAfter } : {}),
        },
        { timeout: Math.max(1, deadline - Date.now()) },
      )
      .catch(traceReadTimeout);
  // The turns don't depend on the items, so ask for both now.
  const firstTurns = readTurns(cursor.turnAfter);
  // The failure is thrown where the turns are used.
  firstTurns.catch(() => {});
  for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
    if (Date.now() >= deadline) return false;
    const before = after;
    const page = await api
      .listItems(
        session.id,
        {
          limit: 100,
          order: "asc",
          ...(after ? { after } : {}),
        },
        { timeout: Math.max(1, deadline - Date.now()) },
      )
      .catch(traceReadTimeout);
    if (!page) return false;
    let blocked = false;
    for (const item of page.data) {
      if (Date.now() >= deadline) return false;
      // SAFETY: SDK item type lacks a `status` field; widen to access the runtime property
      const object = item as unknown as Record<string, unknown>;
      if (
        object.status === "in_progress" ||
        (object.status === null && !["idle", "failed"].includes(session.status))
      ) {
        blocked = true;
        break;
      }
      if (
        item.type === "function_call" &&
        run.snapshot.agent.mode !== "vanilla"
      ) {
        const call = await store.call(
          run.id,
          `${run.phase}:${session.id}`,
          item.call_id,
        );
        if (
          call?.state !== "done" &&
          !["idle", "failed"].includes(session.status)
        ) {
          blocked = true;
          break;
        }
        if (
          call?.state !== "done" &&
          item.name === "browser" &&
          item.arguments &&
          typeof item.arguments === "object" &&
          "action" in item.arguments &&
          item.arguments.action === "fill" &&
          "value" in item.arguments &&
          typeof item.arguments.value === "string"
        )
          secrets.push(item.arguments.value);
      }
      const id =
        item.id ||
        createHash("sha256").update(JSON.stringify(item)).digest("hex");
      const source = `item:${session.id}:${id}`;
      {
        const role = "role" in item ? item.role : undefined;
        const name =
          item.type === "message"
            ? role === "user"
              ? "User message"
              : "Agent message"
            : item.type === "reasoning"
              ? "Reasoning summary"
              : typeof object.name === "string"
                ? object.name
                : typeof object.title === "string" && object.title
                  ? object.title
                  : item.type.replaceAll("_", " ");
        const text =
          "content" in item
            ? item.content
                .filter((part) => "text" in part)
                .map((part) => ("text" in part ? part.text : ""))
                .join("\n")
            : "summary" in item
              ? item.summary.map((part) => part.text).join("\n")
              : "";
        const isTool = !["message", "reasoning"].includes(item.type);
        const provided = (value: unknown) =>
          value !== undefined && value !== null && value !== "";
        const diagnostics = isTool
          ? {
              input: [object.arguments, object.input, object.action].some(
                provided,
              )
                ? ("provided" as const)
                : ("unavailable" as const),
              output: provided(object.output)
                ? ("provided" as const)
                : ("unavailable" as const),
              error: provided(object.error)
                ? ("provided" as const)
                : ("unavailable" as const),
            }
          : undefined;
        const timestamp = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0
            ? Math.round(value * 1000)
            : undefined;
        const startedAt = timestamp(object.started_at);
        const endedAt = timestamp(object.completed_at);
        const preview =
          text ||
          (object.status === "failed"
            ? provided(object.error)
              ? JSON.stringify(object.error)
              : "Provider supplied no error details."
            : "");
        await save(
          traceStep(run, source, {
            type:
              item.type === "message"
                ? "message"
                : item.type === "reasoning"
                  ? "reasoning"
                  : "tool",
            name,
            status:
              typeof object.status === "string" ? object.status : "completed",
            sessionId: session.id,
            turnId: item.turn_id,
            ...(item.id ? { itemId: item.id } : {}),
            ...(typeof object.call_id === "string"
              ? { callId: object.call_id }
              : {}),
            parentId: spanId(`turn:${session.id}:${item.turn_id}`),
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(diagnostics ? { diagnostics } : {}),
            timing: startedAt !== undefined ? "provider" : "observed",
            preview: redact(preview, secrets).slice(0, 500),
          }),
          item,
        );
      }
      if (item.id) after = item.id;
    }
    if (blocked) break;
    if (!page.has_more) {
      complete = true;
      break;
    }
    ensure(
      page.data.length > 0 &&
        page.data.at(-1)?.id === after &&
        before !== after,
      "Trace page has no valid cursor.",
      502,
    );
  }
  // Turn timestamps and usage come from the provider. Pending turns get a
  // separate immutable status record; the view selects their latest state.
  let turnAfter = cursor.turnAfter;
  let turnsComplete = false;
  for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
    if (Date.now() >= deadline) return false;
    const before = turnAfter;
    const page = await (pageNumber ? readTurns(turnAfter) : firstTurns);
    if (!page) return false;
    let pending = false;
    for (const turn of page.data) {
      if (Date.now() >= deadline) return false;
      const source = `turn:${session.id}:${turn.id}:${turn.status}:${Date.now()}`;
      if (cursor.turnId !== turn.id || cursor.turnStatus !== turn.status)
        await save(
          traceStep(run, source, {
            spanId: spanId(`turn:${session.id}:${turn.id}`),
            parentId: sessionSpan,
            type: "turn",
            name: "Model turn",
            status: turn.status,
            sessionId: session.id,
            turnId: turn.id,
            startedAt: Math.round((turn.started_at || turn.created_at) * 1000),
            ...(turn.completed_at
              ? { endedAt: Math.round(turn.completed_at * 1000) }
              : {}),
            timing: "provider",
          }),
          turn,
        );
      if (!["completed", "failed", "cancelled"].includes(turn.status)) {
        pending = true;
        // A turn that stopped at the budget waits for a higher one. Nothing
        // more arrives while its session is idle. The saved cursor stays before
        // it, so a resumed turn still gets its final status.
        turnsComplete = turn.status === "waiting" && session.status === "idle";
        break;
      }
      turnAfter = turn.id;
    }
    if (pending) {
      break;
    }
    if (!page.has_more) {
      turnsComplete = true;
      break;
    }
    ensure(
      page.data.length && turnAfter && before !== turnAfter,
      "Trace turn page has no valid cursor.",
      502,
    );
  }
  return complete && turnsComplete;
}

// Read the standard export once before cleanup. Late/unpublished traces and
// permission failures are evidence gaps, never grounds to keep buying runtime.
export async function captureProviderDiagnostics(
  store: Storage,
  run: Run,
  api: AgentsAPI,
  sessionId: string,
  secrets: string[],
) {
  // They can hold a private repository's code.
  if (run.investigation?.private) return;
  const source = `provider-diagnostics:${sessionId}`;
  if ((await store.forRun("evidence", run.id, false, { source })).length)
    return;
  let status = "completed";
  let payload: unknown;
  try {
    const page = await api.listDiagnostics(sessionId);
    const traces = [];
    let bytes = 0;
    let truncated = !!page.has_more;
    for (const item of page.data) {
      const size = Buffer.byteLength(JSON.stringify(item));
      if (bytes + size > 1500000) {
        truncated = true;
        break;
      }
      traces.push(item);
      bytes += size;
    }
    if (!traces.length) status = "unavailable";
    payload = {
      traces,
      truncated,
      ...(!traces.length
        ? {
            reason: truncated
              ? "Provider diagnostics exceeded the storage limit."
              : "Provider supplied no published traces at cleanup.",
          }
        : {}),
    };
  } catch (error) {
    status = "unavailable";
    payload = {
      reason: "Provider diagnostics could not be read before cleanup.",
      ...(error instanceof Error
        ? { error: redact(error.message, secrets).slice(0, 4000) }
        : {}),
      ...(error instanceof APIError && error.status
        ? { httpStatus: error.status }
        : {}),
    };
  }
  const saved = run.blockers?.length
    ? await store.forRun("evidence", run.id, false, { trace: false })
    : [];
  await saveTrace(
    store,
    run,
    traceStep(run, source, {
      type: "evidence",
      name: "Provider diagnostics",
      status,
      sessionId,
      parentId: spanId(`session:${sessionId}`),
      timing: "observed",
      preview:
        status === "unavailable"
          ? "Provider diagnostics unavailable. Open the saved evidence for details."
          : "",
    }),
    {
      export: payload,
      ...(run.blockers?.length
        ? {
            failureContext:
              saved.find(
                (e) =>
                  e.action.path === "/workspace/outputs/failure-context.json",
              )?.id || "Unavailable: no failure context artifact was retained.",
            screenshot:
              saved.find(
                (e) =>
                  e.action.path === "/workspace/outputs/failure-screenshot.png",
              )?.id || "Unavailable: no failure screenshot was retained.",
          }
        : {}),
    },
    secrets,
  );
}

export function evidenceTrace(run: Run, parent?: TraceStep) {
  const source = `evidence:${randomUUID()}`;
  return traceStep(run, source, {
    type: "evidence",
    name: "Evidence",
    status: "completed",
    parentId: parent?.spanId || spanId(`run:${run.id}`),
    sessionId: parent?.sessionId,
    turnId: parent?.turnId,
    callId: parent?.callId,
    timing: "observed",
  });
}

// OTLP JSON uses hexadecimal IDs and decimal strings for nanosecond timestamps.
// This is a download only; Lux does not create or operate an external collector.
export function traceExport(run: Run, evidence: Evidence[]) {
  const latest = new Map<string, Evidence>();
  for (const item of evidence)
    if (item.trace && !item.trace.fragmentOf)
      latest.set(item.trace.spanId, item);
  const root = spanId(`run:${run.id}`),
    traceId = run.id.replaceAll("-", "");
  const nano = (ms: number) => (BigInt(Math.round(ms)) * 1000000n).toString();
  const spans = [
    {
      traceId,
      spanId: root,
      parentSpanId: "",
      name: run.snapshot.agent.name,
      kind: 1,
      startTimeUnixNano: nano(Date.parse(run.createdAt)),
      endTimeUnixNano: nano(
        Date.parse(run.completedAt || run.updatedAt || run.createdAt),
      ),
      attributes: [{ key: "lux.run.id", value: { stringValue: run.id } }],
      status: { code: run.state === "failed" ? 2 : 0 },
      events: [] as {
        timeUnixNano: string;
        name: string;
        attributes: { key: string; value: { stringValue: string } }[];
      }[],
    },
  ];
  for (const item of latest.values()) {
    const step = item.trace!;
    const start = step.startedAt || Date.parse(item.createdAt),
      end = step.endedAt || start;
    spans.push({
      traceId,
      spanId: step.spanId,
      parentSpanId:
        step.parentId && latest.has(step.parentId) ? step.parentId : root,
      name: step.name,
      kind: step.type === "turn" ? 3 : 1,
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(Math.max(start, end)),
      attributes: Object.entries({
        "lux.phase": item.phase,
        "lux.evidence.id": item.id,
        "lux.timing": step.timing,
        "lux.status": step.status,
        "gen_ai.conversation.id": step.sessionId || "",
        "lux.turn.id": step.turnId || "",
        "lux.call.id": step.callId || "",
      }).map(([key, value]) => ({ key, value: { stringValue: value } })),
      status: {
        code:
          step.status === "failed"
            ? 2
            : ["completed", "idle"].includes(step.status)
              ? 1
              : 0,
      },
      events: item.observation.body
        ? [
            {
              name: "lux.content",
              timeUnixNano: nano(Date.parse(item.createdAt)),
              attributes: [
                { key: "body", value: { stringValue: item.observation.body } },
              ],
            },
          ]
        : [],
    });
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "lux" } }],
        },
        scopeSpans: [{ scope: { name: "lux.agent", version: "1" }, spans }],
      },
    ],
  };
}

export async function modelTraceSecrets(
  store: PostgresStore,
  run: Run,
  key?: string | null,
) {
  const credentials = (
    await store.query(
      "SELECT name,value FROM lux_secrets WHERE owner=$1 AND project_id=$2",
      [store.owner, run.snapshot.project.id],
    )
  ).rows;
  const secrets = credentials.flatMap((row) => {
    const context = `${store.owner}:${run.snapshot.project.id}:${row.name}`;
    if (row.name.startsWith("api:"))
      return [
        JSON.parse(openApiCredential(row.value, context)).value as string,
      ];
    const value = unseal(row.value, context);
    try {
      const parsed = JSON.parse(value);
      return [
        value,
        ...Object.values(parsed).filter(
          (item): item is string => typeof item === "string",
        ),
      ];
    } catch {
      return [value];
    }
  });
  if (key) secrets.push(key);
  for (const row of (
    await store.query(
      "SELECT hash,value FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    )
  ).rows)
    secrets.push(
      unseal(row.value, `${store.owner}:trace:${run.id}:${row.hash}`),
    );

  return secrets;
}
