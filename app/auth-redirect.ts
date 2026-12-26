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
    return url.origin === "https://lux.invalid" ? withoutPageTitle(value) : "/";
  } catch {
    return "/";
  }
}

export function authUrl(path: string, redirectUrl: string) {
  return `${path}?redirect_url=${encodeURIComponent(withoutPageTitle(redirectUrl))}`;
}

// Sign-in opened because the workspace rejected an expired session.
export const SESSION_ENDED_REASON = "session-ended";

export function sessionEndedUrl(redirectUrl: string) {
  return `${authUrl("/sign-in", redirectUrl)}&reason=${SESSION_ENDED_REASON}`;
}
