"use client";

import { useEffect } from "react";

/**
 * Gives the page after an account page a history of its own.
 *
 * Signing in and out goes through Next's router, which keeps one page loaded.
 * The dashboard writes its address without Next (web/address.ts). In one page
 * with a sign-in form, Next would write an old address over the dashboard's,
 * and would leave the form on screen after Back or Forward.
 */
export function AccountHistory() {
  useEffect(() => {
    const page = window.location.pathname;
    // Clerk's sign-in has steps of its own below its address.
    const left = () =>
      window.location.pathname !== page &&
      !window.location.pathname.startsWith(`${page}/`);
    // An address of the dashboard's, which Next ignores.
    const moved = (event: PopStateEvent) => {
      if (!event.state && left()) window.location.reload();
    };
    window.addEventListener("popstate", moved);
    return () => {
      window.removeEventListener("popstate", moved);
      if (left()) window.location.reload();
    };
  }, []);
  return null;
}
