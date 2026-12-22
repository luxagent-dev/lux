import { changeRecipientLink } from "../../../src/alert-recipients";
import { UserError } from "../../../src/domain";
import { failure, requestDiagnostics } from "../../../src/hosted-api";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The emailed link is the credential, so this needs no account or CSRF value.
// Mail apps post here without an action to unsubscribe in one step (RFC 8058);
// they need a plain success, not a redirect. The page's buttons name an action.
async function execute(request: Request) {
  const query = new URL(request.url).searchParams;
  const token = query.get("token") || "";
  const action = query.get("action");
  try {
    if (action === null) {
      await changeRecipientLink(token, "unsubscribe");
      return new Response(null, { headers: { "Cache-Control": "no-store" } });
    }
    if (action !== "confirm" && action !== "unsubscribe")
      throw new UserError("Choose an action.");
    let full = false;
    try {
      await changeRecipientLink(token, action);
    } catch (error) {
      // The page explains a link that expired or was removed.
      if (!(error instanceof UserError) || error.status >= 500) throw error;
      full = error.status === 409;
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: `/alert-emails?token=${encodeURIComponent(token)}${full ? "&full=1" : ""}`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
