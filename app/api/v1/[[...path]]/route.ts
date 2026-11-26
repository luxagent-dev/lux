import { after } from "next/server";
import { flushTelemetry } from "../../../../src/observability";
import { customerAccount } from "../../../../src/customer-account";
import { customerRequest } from "../../../../src/customer-requests";
import { hostedAPI, failure } from "../../../../src/hosted-api";
import { authChallenge } from "../../../../src/agent-oauth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
async function handle(request: Request) {
  after(flushTelemetry);
  try {
    const access = await customerAccount(request);
    return await customerRequest(request, access, (bufferedRequest, store) =>
      hostedAPI(bufferedRequest, access.owner, access, store),
    );
  } catch (error) {
    return authChallenge(request, failure(error));
  }
}
export {
  handle as GET,
  handle as POST,
  handle as PUT,
  handle as PATCH,
  handle as DELETE,
};
