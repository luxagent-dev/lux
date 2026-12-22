import { handleStripeBillingWebhook } from "../../../../src/billing";
import { failure, requestDiagnostics } from "../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: Request) {
  try {
    return await handleStripeBillingWebhook(request);
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
