import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { ensure } from "../../../../../src/domain";
import { finishInstallation } from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const { userId } = await auth();
    ensure(userId, "Sign in to connect GitHub.", 401);
    ensure(
      !request.nextUrl.searchParams.has("error"),
      "GitHub connection was not approved.",
      400,
    );
    const store = new PostgresStore(`clerk:${userId}`);
    await requireCurrentSchema(store);
    await finishInstallation(
      store,
      request.cookies.get("lux_github_install")?.value,
      request.nextUrl.searchParams.get("state"),
      request.nextUrl.searchParams.get("code"),
    );
    const response = NextResponse.redirect(
      `${appOrigin()}/?github=connected#agents`,
    );
    response.cookies.set("lux_github_install", "", {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 0,
    });
    return response;
  } catch (error) {
    return failure(error);
  }
}
