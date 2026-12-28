/** What to tell a person whose request GitHub refused for coming too often, or
 * nothing for any other answer. GitHub uses 403 for some of its limits. */
export function githubLimit(response: Response, body = "", now = Date.now()) {
  const after = response.headers.get("retry-after");
  const spent = response.headers.get("x-ratelimit-remaining") === "0";
  if (
    response.status !== 429 &&
    !(response.status === 403 && (after || spent || /rate limit/i.test(body)))
  )
    return undefined;
  const seconds = after
    ? Number(after)
    : spent
      ? Number(response.headers.get("x-ratelimit-reset")) - now / 1000
      : 0;
  // Without a time, GitHub asks to wait at least a minute.
  const minutes = seconds > 60 ? Math.ceil(seconds / 60) : 1;
  return `GitHub is limiting requests from Lux. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
}
