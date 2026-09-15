import {
  resourceMetadata,
  oauthResponse,
  oauthFailure,
} from "../../../../src/agent-oauth";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const suffix = new URL(request.url).pathname.replace(
      "/.well-known/oauth-protected-resource",
      "",
    );
    if (!["", "/mcp", "/api/v1"].includes(suffix))
      return new Response(null, { status: 404 });
    return oauthResponse(resourceMetadata(suffix || "/mcp"));
  } catch (error) {
    return oauthFailure(error);
  }
}
