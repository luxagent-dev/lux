import { authUrl, safeAuthRedirect } from "./auth-redirect.ts";
import { replaceAddress } from "../web/address.ts";

const key = "lux-workspace-invitation";
const lifetime = 10 * 60_000;

export function workspaceInvitation() {
  return location.pathname === "/"
    ? new URLSearchParams(location.search).get("workspaceInvite")
    : null;
}

function joinPath(token: string) {
  return safeAuthRedirect(
    `/?${new URLSearchParams({ workspaceInvite: token })}`,
  );
}

// Keep one invitation in this tab. Only the reference travels through sign-in.
export function invitationSignIn(token: string) {
  if (!token || joinPath(token) === "/") return "/";
  try {
    const ref = crypto.randomUUID();
    sessionStorage.setItem(
      key,
      JSON.stringify({ ref, token, expires: Date.now() + lifetime }),
    );
    return authUrl("/sign-in", `/?resumeInvitation=${ref}`);
  } catch {
    return "/";
  }
}

// Run before the dashboard reads its address, and on the account pages so
// an abandoned sign-in also expires while the tab stays open.
export function resumeInvitation() {
  const ref =
    location.pathname === "/" &&
    new URLSearchParams(location.search).get("resumeInvitation");
  if (ref) replaceAddress("/");
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const remaining = saved.expires - Date.now();
    const valid = remaining > 0 && remaining <= lifetime;
    if (!valid || (ref && saved.ref === ref)) {
      sessionStorage.removeItem(key);
      if (valid && typeof saved.token === "string" && saved.token)
        location.replace(joinPath(saved.token));
      return;
    }
    const timer = window.setTimeout(() => {
      try {
        if (sessionStorage.getItem(key) === raw) sessionStorage.removeItem(key);
      } catch {
        // Storage may have become unavailable.
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  } catch {
    // Without tab storage, use the ordinary dashboard.
  }
}
