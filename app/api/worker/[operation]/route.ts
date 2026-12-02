import { after } from "next/server";
import { flushTelemetry } from "../../../../src/observability";
import { workerAPI } from "../../../../src/worker-api";
import { failure, requestDiagnostics } from "../../../../src/hosted-api";
export const runtime = "nodejs";
export const maxDuration = 60;
async function execute(
  request: Request,
  { params }: { params: Promise<{ operation: string }> },
) {
  after(flushTelemetry);
  try {
    return await workerAPI(request, (await params).operation);
  } catch (error) {
    return failure(error);
  }
}

export function POST(
  request: Request,
  context: { params: Promise<{ operation: string }> },
) {
  return requestDiagnostics(request, () => execute(request, context));
}
