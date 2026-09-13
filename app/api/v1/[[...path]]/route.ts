import { clerkClient } from "@clerk/nextjs/server";
import {
  authenticateCustomer,
  requiredScope,
} from "../../../../src/customer-access";
import { customerRequest } from "../../../../src/customer-requests";
import { hostedAPI, failure } from "../../../../src/hosted-api";
import { ensure } from "../../../../src/domain";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
async function handle(request: Request) {
  try {
    const access = await authenticateCustomer(request);
    // Tokens cannot outlive a deleted or disabled customer account.
    const user = await (
      await clerkClient()
    ).users.getUser(access.owner.replace(/^clerk:/, ""));
    ensure(!user.banned && !user.locked, "Account access is disabled.", 403);
    ensure(
      access.scopes.includes(
        requiredScope(request.method, new URL(request.url).pathname),
      ),
      "API token does not permit this operation.",
      403,
    );
    return await customerRequest(request, access.owner, (store) =>
      hostedAPI(request, access.owner, access, store),
    );
  } catch (error) {
    return failure(error);
  }
}
export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
