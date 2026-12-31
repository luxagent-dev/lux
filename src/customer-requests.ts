import { admissionTransaction } from "./repository-admission.ts";
import { workspacePermission } from "./workspace-permissions.ts";
import {
  withWorkspaceRequest,
  currentWorkspaceRequest,
} from "./workspace-request.ts";
import { requireCleanupAcknowledgementAccess } from "./deleted-account-recovery-access.ts";
import {
  requireAccountNotDeleted,
  withCustomerOperation,
} from "./account-status.ts";
import { PostgresStore, database } from "./postgres.ts";
import { enforceRequestRate } from "./request-rates.ts";
import { digest } from "./secrets.ts";
import {
  ensure,
  agentSchema,
  setupSchema,
  agentPatchSchema,
  agentCopySchema,
} from "./domain.ts";
import { jsonBody, csrf, investigationDraftKey } from "./hosted-api.ts";
import { requiredScope, requireSchedulePermission } from "./customer-access.ts";
import type { CustomerAccess } from "./customer-access.ts";
import type { Pool } from "pg";

// Request receipts replay a lost response when a client retries. Retries come
// within minutes, so the scheduled sweep removes receipts after this window.
export const requestReceiptDays = 30;
export async function removeOldRequestReceipts(pool: Pool, limit = 500) {
  await pool.query(
    `DELETE FROM lux_workspace_directory_events WHERE ctid=ANY(ARRAY(
    SELECT ctid FROM lux_workspace_directory_events WHERE received_at<now()-interval '30 days' LIMIT $1))`,
    [limit],
  );
  // Delete by row address so only the index and the old rows are read.
  // Receipts are never updated, so an address cannot change mid-statement.
  await pool.query(
    `DELETE FROM lux_customer_requests WHERE ctid = ANY(ARRAY(
       SELECT ctid FROM lux_customer_requests
       WHERE created_at < now() - make_interval(days => $1) LIMIT $2))`,
    [requestReceiptDays, limit],
  );
}

function executeCustomerRequest(
  request: Request,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
  sharedStore?: PostgresStore,
) {
  return withCustomerOperation(() => execute(request, sharedStore));
}

// The account lock also covers the normal UI operations. A lost response must
// not create another project, agent, test, or billable run when it is retried.
export async function customerRequest(
  request: Request,
  access: CustomerAccess,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
  sharedStore?: PostgresStore,
) {
  return withWorkspaceRequest(
    request,
    access.actor || access.owner,
    access,
    (context) =>
      scopedCustomerRequest(
        request,
        {
          ...access,
          owner: context.owner,
          actor: context.actor,
          scopes: [...context.scopes],
        },
        execute,
        sharedStore,
      ),
  );
}

async function scopedCustomerRequest(
  request: Request,
  access: CustomerAccess,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
  sharedStore?: PostgresStore,
) {
  const path = new URL(request.url).pathname;
  const owner = access.owner;
  await enforceRequestRate(
    sharedStore?.pool || database,
    owner,
    request.method,
    new Date(),
    currentWorkspaceRequest(),
  );
  ensure(
    access.scopes.includes(
      currentWorkspaceRequest()?.company
        ? workspacePermission(
            request.method,
            path,
            currentWorkspaceRequest()?.role,
          )
        : requiredScope(request.method, path),
    ),
    "API token does not permit this operation.",
    403,
  );
  if (path === "/api/v1/operator/cleanup/acknowledge")
    await requireCleanupAcknowledgementAccess(
      new PostgresStore(owner, sharedStore?.pool),
      access,
    );
  const replayControl =
    /^\/api\/v1\/runs\/[a-f0-9-]{36}\/control$/.test(path) &&
    request.headers.has("idempotency-key");
  const replayAgentEdit =
    ["PUT", "PATCH"].includes(request.method) &&
    /^\/api\/v1\/agents\/[a-f0-9-]{36}$/.test(path) &&
    request.headers.has("idempotency-key");
  if (
    (request.method !== "POST" && !replayAgentEdit) ||
    (!replayControl &&
      !replayAgentEdit &&
      !/^\/api\/v1\/(operator\/cleanup\/acknowledge|projects|agents|setup|tests|agents\/[a-f0-9-]{36}\/(?:runs|copy|organization)|findings\/[a-f0-9-]{36}\/(?:verify-fix|regression|repair))$/.test(
        path,
      ))
  )
    return executeCustomerRequest(request, execute, sharedStore);
  const suppliedKey = request.headers.get("idempotency-key");
  const key = suppliedKey;
  ensure(
    key && /^[A-Za-z0-9_-]{16,100}$/.test(key),
    "Supply an Idempotency-Key of 16 to 100 letters, digits, underscores, or hyphens.",
  );
  const submitted =
    path.endsWith("/runs") && !request.body ? null : await jsonBody(request);
  // The dashboard wraps the original input so a receipt check cannot create
  // anything, even on a server that only understands the strict setup schema.
  const checking =
    path === "/api/v1/setup" &&
    access.id === "session" &&
    submitted !== null &&
    typeof submitted === "object" &&
    "check" in submitted;
  const body = checking ? submitted.check : submitted;
  if (path === "/api/v1/agents")
    requireSchedulePermission(access, agentSchema.parse(body));
  if (path === "/api/v1/setup") {
    const input = setupSchema.parse(body);
    requireSchedulePermission(access, input.agent);
    ensure(
      !input.start || access.scopes.includes("run"),
      "Launching an agent requires run permission as well as write permission.",
      403,
    );
  }
  // Read the bounded body once. Cancelling one side of a cloned stream can
  // wait forever for the other, unread side to be cancelled.
  const bufferedRequest = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body:
      body === null && path.endsWith("/runs")
        ? undefined
        : JSON.stringify(body),
  });
  const receiptKey = currentWorkspaceRequest()?.company
    ? `${digest(currentWorkspaceRequest()!.actor)}:${key}`
    : key;
  const fingerprint = digest(
    JSON.stringify([
      request.method,
      path,
      body,
      ...(replayAgentEdit ? [request.headers.get("if-match")] : []),
    ]),
  );
  const store = sharedStore || new PostgresStore(owner);
  // The handler must use this store so admission and the receipt commit together.
  const agentId = !sharedStore
    ? /^\/api\/v1\/agents\/([a-f0-9-]{36})\/runs$/.exec(path)?.[1]
    : undefined;
  return withCustomerOperation(() =>
    admissionTransaction(store, { agentId }, async () => {
      await requireAccountNotDeleted(store);
      if (request.method === "PATCH" && replayAgentEdit) {
        const current = await store.get("agent", path.split("/").at(-1)!);
        const patch = agentPatchSchema.parse(body);
        requireSchedulePermission(access, current);
        requireSchedulePermission(access, { ...current, ...patch });
      }
      if (path.endsWith("/copy")) {
        const input = agentCopySchema.parse(body);
        requireSchedulePermission(access, {
          intervalMinutes: input.intervalMinutes || 0,
          cronExpression: input.cronExpression,
        });
        ensure(
          !input.start || access.scopes.includes("run"),
          "Copying and starting an agent requires run permission.",
          403,
        );
      }
      const existing = (
        await store.query(
          "SELECT * FROM lux_customer_requests WHERE owner=$1 AND request_key=$2",
          [owner, receiptKey],
        )
      ).rows[0];
      if (existing) {
        ensure(
          existing.fingerprint === fingerprint,
          "This Idempotency-Key was already used for a different request.",
          409,
        );
        return Response.json(existing.response, {
          status: existing.status,
          headers: {
            "Cache-Control": "no-store",
            "Idempotency-Replayed": "true",
          },
        });
      }
      if (checking)
        return Response.json(
          { agent: null },
          { headers: { "Cache-Control": "no-store" } },
        );
      const response = await execute(bufferedRequest, store);
      if (response.ok)
        await store.query(
          "INSERT INTO lux_customer_requests(owner,request_key,fingerprint,status,response) VALUES($1,$2,$3,$4,$5)",
          [
            owner,
            receiptKey,
            fingerprint,
            response.status,
            JSON.stringify(await response.clone().json()),
          ],
        );
      return response;
    }),
  );
}

// Signed-in commands use the same durable receipts without changing their
// browser identity or bypassing the handler's origin and CSRF checks.
export async function sessionRequest(
  request: Request,
  actor: string,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
  sessionId?: string,
) {
  return withWorkspaceRequest(
    request,
    actor,
    undefined,
    (context) => scopedSessionRequest(request, context.owner, execute),
    sessionId,
  );
}

async function scopedSessionRequest(
  request: Request,
  owner: string,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
) {
  if (request.method === "GET" || !request.headers.has("idempotency-key")) {
    await enforceRequestRate(
      database,
      owner,
      request.method,
      new Date(),
      currentWorkspaceRequest(),
    );
    return executeCustomerRequest(request, execute, new PostgresStore(owner));
  }
  ensure(
    process.env.APP_ORIGIN &&
      request.headers.get("origin") === process.env.APP_ORIGIN,
    "Cross-origin changes are not permitted.",
    403,
  );
  ensure(
    digest(request.headers.get("x-lux-csrf") || "") ===
      digest(csrf(currentWorkspaceRequest()?.selectedOwner || owner)),
    "Reload before making changes.",
    403,
  );
  const url = new URL(request.url);
  // Another tab may have changed the signed-in person inside the same company.
  if (url.pathname === "/api/setup" && request.headers.has("x-lux-draft"))
    ensure(
      request.headers.get("x-lux-draft") ===
        digest(investigationDraftKey(owner)),
      "Reload before making changes.",
      403,
    );
  url.pathname = url.pathname.replace(/^\/api(?=\/|$)/, "/api/v1");
  return customerRequest(
    new Request(url, request),
    {
      id: "session",
      owner,
      scopes: [
        "admin",
        "billing",
        "read",
        "write",
        "run",
        "credentials",
        "cleanup",
        "review",
        "observe",
      ],
    },
    execute,
  );
}
