import { timingSafeEqual } from "node:crypto";
import { dispatch } from "../../../src/dispatch";
import { failure } from "../../../src/hosted-api";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function GET(request: Request) {
  const actual = Buffer.from(request.headers.get("authorization") || ""),
    expected = Buffer.from(`Bearer ${process.env.CRON_SECRET || ""}`);
  if (
    !process.env.CRON_SECRET ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  )
    return new Response("Unauthorized", { status: 401 });
  try {
    return Response.json(await dispatch());
  } catch (error) {
    return failure(error);
  }
}
