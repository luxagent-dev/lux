import type { Instrumentation } from "next";

// Next calls this when a page crashes on the server. The person sees "Could
// not load this view"; the cause goes to the platform logs. Log the route's
// pattern, never its address, which can hold a sign-in or email token. API
// routes log their own failures.
export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  { routePath, routeType },
) => {
  if (process.env.NEXT_RUNTIME !== "nodejs" || routeType === "route") return;
  const { log } = await import("./src/operational-logs.ts");
  log.error("A page crashed on the server", {
    route: routePath,
    method: request.method,
    error,
  });
};
