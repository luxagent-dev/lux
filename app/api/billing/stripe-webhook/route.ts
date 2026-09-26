import { handleStripeBillingWebhook } from "../../../../src/billing";
import { failure } from "../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    return await handleStripeBillingWebhook(request);
  } catch (error) {
    return failure(error);
  }
}
