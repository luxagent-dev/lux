import { after } from "next/server";
import { flushTelemetry } from "../../src/observability";
import { customerAccount } from "../../src/customer-account";
import { customerMCP, mcpFailure } from "../../src/customer-mcp";
import { appOrigin, authChallenge } from "../../src/agent-oauth";
import { failure, requestDiagnostics } from "../../src/hosted-api";
import { ensure } from "../../src/domain";
import { DatabaseUnavailableError, httpFailure } from "../../src/http-errors";
import { useAfterResponse } from "../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
function allowedOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return (
    !origin ||
    [
      appOrigin(),
      ...(process.env.LUX_MCP_ALLOWED_ORIGINS || "").split(",").filter(Boolean),
    ].includes(origin)
  );
}
function cors(request: Request, response: Response) {
  const origin = request.headers.get("origin");
  if (origin && allowedOrigin(request)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Vary", "Origin");
    response.headers.set(
      "Access-Control-Expose-Headers",
      "WWW-Authenticate, X-Lux-Request-Id",
    );
  }
  response.headers.set("Cache-Control", "no-store");
  return response;
}
function handle(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
async function execute(request: Request) {
  after(flushTelemetry);
  const message = request.method === "POST" ? request.clone() : undefined;
  try {
    ensure(
      allowedOrigin(request),
      "This browser origin cannot use Lux MCP.",
      403,
    );
    const access = await customerAccount(request);
    return cors(request, await customerMCP(request, access));
  } catch (error) {
    const response = authChallenge(request, failure(error));
    return cors(
      request,
      message && httpFailure(error).cause instanceof DatabaseUnavailableError
        ? await mcpFailure(message, response)
        : response,
    );
  }
}
export { handle as POST, handle as GET, handle as DELETE };
export function OPTIONS(request: Request) {
  if (!allowedOrigin(request)) return new Response(null, { status: 403 });
  return cors(
    request,
    new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id",
        "Access-Control-Max-Age": "600",
      },
    }),
  );
}
