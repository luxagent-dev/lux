import { currentIdentity } from "../../../identity";
import { after } from "next/server";
import { ensure } from "../../../../src/domain.ts";
import { jsonBody, requestDiagnostics } from "../../../../src/hosted-api.ts";
import { flushLogs } from "../../../../src/operational-logs.ts";
import {
  receiveBrowserDiagnostic,
  receiveSignedOutBrowserDiagnostic,
} from "../../../../src/browser-diagnostics.ts";
import { PostgresStore } from "../../../../src/postgres.ts";
import { requireCurrentSchema } from "../../../../src/schema.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  after(flushLogs);
  return requestDiagnostics(request, async () => {
    // Origin + JSON prevent cross-site writes before the app has obtained its
    // CSRF token. Reports from sign-in and sign-up pages have no session.
    ensure(
      process.env.APP_ORIGIN &&
        request.headers.get("origin") === process.env.APP_ORIGIN,
      "Cross-origin reports are not permitted.",
      403,
    );
    const identity = await currentIdentity();
    const body = await jsonBody(request, 8192);
    if (!identity)
      return Response.json(receiveSignedOutBrowserDiagnostic(body), {
        status: 202,
        headers: { "Cache-Control": "no-store" },
      });
    const store = new PostgresStore(identity.owner);
    await requireCurrentSchema(store);
    return Response.json(await receiveBrowserDiagnostic(body, store), {
      status: 202,
      headers: { "Cache-Control": "no-store" },
    });
  });
}
