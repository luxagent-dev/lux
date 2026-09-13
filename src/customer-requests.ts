import { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import { ensure } from "./domain.ts";
import { jsonBody } from "./hosted-api.ts";

// The account lock also covers the normal UI operations. A lost response must
// not create another project, agent, test, or billable run when it is retried.
export async function customerRequest(
  request: Request,
  owner: string,
  execute: (store?: PostgresStore) => Promise<Response>,
) {
  const path = new URL(request.url).pathname;
  if (
    request.method !== "POST" ||
    !/^\/api\/v1\/(projects|agents|tests|agents\/[a-f0-9-]{36}\/runs)$/.test(
      path,
    )
  )
    return execute();
  const key = request.headers.get("idempotency-key");
  ensure(
    key && /^[A-Za-z0-9_-]{16,100}$/.test(key),
    "Supply an Idempotency-Key of 16 to 100 letters, digits, underscores, or hyphens.",
  );
  const body =
    path.endsWith("/runs") && !request.body
      ? null
      : await jsonBody(request.clone());
  const fingerprint = digest(JSON.stringify([request.method, path, body]));
  const store = new PostgresStore(owner);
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
    const response = await execute(store);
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
