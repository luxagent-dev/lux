"use client";

import { useEffect } from "react";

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
    // The page listened by itself until now (early in auth-page.tsx).
    window.onpopstate = null;
    return () => window.removeEventListener("popstate", moved);
  }, []);
  return null;
}
