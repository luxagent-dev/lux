import { workerAPI } from "../../../../src/worker-api";
import { failure } from "../../../../src/hosted-api";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function POST(
  request: Request,
  { params }: { params: Promise<{ operation: string }> },
) {
  try {
    return await workerAPI(request, (await params).operation);
  } catch (error) {
    return failure(error);
  }
}
