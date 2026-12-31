import { withoutPageTitle } from "../src/page-address.ts";
const MAX_RETURN_LENGTH = 2048;

// Only shorten queries from the homepage, never a supplied return address.
export function homeReturnPath(search: string) {
  const path = "/" + search;
  if (path.length <= MAX_RETURN_LENGTH) return safeAuthRedirect(path);
  const query = new URLSearchParams(search);
  for (const key of ["workspaceInvite", "findingInvite"]) {
    const token = query.get(key);
    if (token)
      return safeAuthRedirect(`/?${new URLSearchParams({ [key]: token })}`);
  }
  return "/";
}

// Both readable paths and dashboard fragments can carry search filters.
function withoutSearchWords(part: string) {
  const index = part.indexOf("?");
  if (index < 0) return part;
  const params = new URLSearchParams(part.slice(index + 1));
  if (!params.has("q") && !params.has("search")) return part;
  params.delete("q");
  params.delete("search");
  return part.slice(0, index) + (params.size ? "?" + params : "");
}

function returnAddress(path: string) {
  const stable = withoutPageTitle(path);
  const hash = stable.indexOf("#");
  if (hash < 0) return withoutSearchWords(stable);
  return (
    withoutSearchWords(stable.slice(0, hash)) +
    withoutSearchWords(stable.slice(hash)).replace(/^#$/, "")
  );
}

export function safeAuthRedirect(value: string | string[] | undefined) {
  if (
    typeof value !== "string" ||
    value.length > MAX_RETURN_LENGTH ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  )
    return "/";
  try {
    const url = new URL(value, "https://lux.invalid");
    return url.origin === "https://lux.invalid" ? returnAddress(value) : "/";
  } catch {
    return "/";
  }
}

// The browser carries an old dashboard fragment to sign-in. An explicit
// destination, such as an invitation, takes precedence.
export function localAuthRedirect(path: string, hash: string) {
  return safeAuthRedirect(
    path === "/" && hash.startsWith("#") ? "/" + hash : path,
  );
}

export function authUrl(path: string, redirectUrl: string) {
  return `${path}?redirect_url=${encodeURIComponent(returnAddress(redirectUrl))}`;
}

// Sign-in opened because the workspace rejected an expired session.
export const SESSION_ENDED_REASON = "session-ended";

export function sessionEndedUrl(redirectUrl: string) {
  return `${authUrl("/sign-in", redirectUrl)}&reason=${SESSION_ENDED_REASON}`;
}
