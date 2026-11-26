export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Public liveness only. External cron heartbeats independently watch reconciliation.
export function GET() {
  return Response.json(
    { status: "ok" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
