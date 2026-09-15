import {
  authorizationMetadata,
  oauthResponse,
  oauthFailure,
} from "../../../src/agent-oauth";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    return oauthResponse(authorizationMetadata());
  } catch (error) {
    return oauthFailure(error);
  }
}
