import { auth } from "@clerk/nextjs/server";
import { timingSafeEqual } from "node:crypto";
import { appOrigin } from "../../../src/agent-oauth";
import { decideActionApproval } from "../../../src/action-approvals";
import {
  requireActiveAccount,
  verifiedAccountEmail,
} from "../../../src/customer-account";
import { csrf, failure } from "../../../src/hosted-api";
import { oauthForm } from "../../../src/oauth-http";
import { PostgresStore } from "../../../src/postgres";
import { UserError } from "../../../src/domain";
export const runtime = "nodejs";
// The owner's decision from the approval page. Agents cannot reach this
// route: it needs a signed-in browser session, the page's CSRF value and
// the app's own origin.
export async function POST(request: Request) {
  try {
    const { userId } = await auth();
    if (!userId || request.headers.get("origin") !== appOrigin())
      throw new UserError("Sign in to Lux and open the request again.", 403);
    const owner = `clerk:${userId}`;
    const form = await oauthForm(request).catch((error: Error) => {
      throw new UserError(error.message, 400);
    });
    const supplied = Buffer.from(form.csrf || "");
    const expected = Buffer.from(csrf(owner));
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new UserError("Open the request again.", 403);
    await requireActiveAccount(owner);
    const id = form.id || "";
    try {
      await decideActionApproval(
        new PostgresStore(owner),
        id,
        { decision: form.decision, duration: form.duration || "once" },
        form.decision === "approve"
          ? await verifiedAccountEmail(owner)
          : undefined,
      );
    } catch (error) {
      // The page shows the request's current state, which explains a
      // request that expired or was already decided.
      if (!(error instanceof UserError)) throw error;
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: `/approve/${encodeURIComponent(id)}`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return failure(error);
  }
}
