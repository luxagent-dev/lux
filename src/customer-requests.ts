import { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import { ensure, agentSchema, setupSchema } from "./domain.ts";
import { jsonBody } from "./hosted-api.ts";
import { requiredScope, requireSchedulePermission } from "./customer-access.ts";
import type { CustomerAccess } from "./customer-access.ts";

// The account lock also covers the normal UI operations. A lost response must
// not create another project, agent, test, or billable run when it is retried.
export async function customerRequest(
  request: Request,
  access: CustomerAccess,
  execute: (request: Request, store?: PostgresStore) => Promise<Response>,
  sharedStore?: PostgresStore,
) {
  const path = new URL(request.url).pathname;
  const owner = access.owner;
  ensure(
    access.scopes.includes(requiredScope(request.method, path)),
    "API token does not permit this operation.",
    403,
  );
  const replayControl =
    /^\/api\/v1\/runs\/[a-f0-9-]{36}\/control$/.test(path) &&
    request.headers.has("idempotency-key");
  const replayAgentEdit =
    request.method === "PUT" &&
    /^\/api\/v1\/agents\/[a-f0-9-]{36}$/.test(path) &&
    request.headers.has("idempotency-key");
  if (
    (request.method !== "POST" && !replayAgentEdit) ||
    (!replayControl &&
      !replayAgentEdit &&
      !/^\/api\/v1\/(projects|agents|setup|tests|agents\/[a-f0-9-]{36}\/runs|findings\/[a-f0-9-]{36}\/(?:verify-fix|regression|repair))$/.test(
        path,
      ))
  )
    return execute(request);
  const key = request.headers.get("idempotency-key");
  ensure(
    key && /^[A-Za-z0-9_-]{16,100}$/.test(key),
    "Supply an Idempotency-Key of 16 to 100 letters, digits, underscores, or hyphens.",
  );
  const body =
    path.endsWith("/runs") && !request.body ? null : await jsonBody(request);
  if (path === "/api/v1/agents")
    requireSchedulePermission(access, agentSchema.parse(body));
  if (path === "/api/v1/setup")
    requireSchedulePermission(access, setupSchema.parse(body).agent);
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
  return store.transaction(async () => {
    const existing = (
      await store.query(
        "SELECT * FROM lux_customer_requests WHERE owner=$1 AND request_key=$2",
        [owner, key],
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
    const response = await execute(bufferedRequest, store);
    if (response.ok)
      await store.query(
        "INSERT INTO lux_customer_requests(owner,request_key,fingerprint,status,response) VALUES($1,$2,$3,$4,$5)",
        [
          owner,
          key,
          fingerprint,
          response.status,
          JSON.stringify(await response.clone().json()),
        ],
      );
    return response;
  });
}
