import { readCheckPicture } from "../../../../../../src/check-pictures.ts";
import {
  failure,
  requestDiagnostics,
} from "../../../../../../src/hosted-api.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Public by signature. GitHub keeps its own copy, so reads stay few.
async function execute(
  _request: Request,
  {
    params,
  }: { params: Promise<{ run: string; evidence: string; signature: string }> },
) {
  try {
    const { run, evidence, signature } = await params;
    return new Response(await readCheckPicture(run, evidence, signature), {
      headers: {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=86400",
        "Content-Security-Policy": "default-src 'none'; img-src data:; sandbox",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return failure(error);
  }
}

export function GET(
  request: Request,
  options: {
    params: Promise<{ run: string; evidence: string; signature: string }>;
  },
) {
  return requestDiagnostics(request, () => execute(request, options));
}
