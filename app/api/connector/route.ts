import { connectorAPI } from "../../../src/connector-api.ts";
import { failure, requestDiagnostics } from "../../../src/hosted-api.ts";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export function POST(request: Request) {
  return requestDiagnostics(request, () =>
    connectorAPI(request).catch(failure),
  );
}
