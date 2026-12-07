import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";
import {
  receiveLinearWebhook,
  verifyLinearWebhook,
} from "../../../../../src/linear-sync";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Linear's OAuth app sends issue updates here for every workspace that
// connected Lux. LINEAR_WEBHOOK_SECRET is that app's webhook signing secret.
export async function POST(request: Request) {
  try {
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 1000000)
      return new Response("Payload too large.", { status: 413 });
    if (!verifyLinearWebhook(body, request.headers.get("linear-signature")))
      return new Response("Invalid Linear signature.", { status: 401 });
    await requireCurrentSchema(new PostgresStore("__linear__"));
    await receiveLinearWebhook(JSON.parse(body.toString()));
    return Response.json({ received: true });
  } catch (error) {
    return failure(error);
  }
}
