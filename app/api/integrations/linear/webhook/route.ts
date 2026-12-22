import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";
import {
  receiveLinearWebhook,
  verifyLinearWebhook,
} from "../../../../../src/linear-sync";
import {
  failure,
  refusal,
  requestDiagnostics,
} from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Linear's OAuth app sends issue updates here for every workspace that
// connected Lux. LINEAR_WEBHOOK_SECRET is that app's webhook signing secret.
async function execute(request: Request) {
  try {
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 1000000) return refusal("Payload too large.", 413);
    if (!verifyLinearWebhook(body, request.headers.get("linear-signature")))
      return refusal("Invalid Linear signature.", 401);
    await requireCurrentSchema(new PostgresStore("__linear__"));
    await receiveLinearWebhook(JSON.parse(body.toString()));
    return Response.json({ received: true });
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
