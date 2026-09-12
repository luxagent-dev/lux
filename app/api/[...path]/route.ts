import { auth } from "../../../auth";
import { hostedAPI, failure } from "../../../src/hosted-api";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
async function handle(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id)
      return Response.json({ error: "Sign in to continue." }, { status: 401 });
    return await hostedAPI(request, session.user.id);
  } catch (error) {
    return failure(error);
  }
}
export { handle as GET, handle as POST, handle as PUT };
