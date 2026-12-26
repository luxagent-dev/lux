"use client";

import { useEffect } from "react";

export function AccountHistory({ local }: { local: boolean }) {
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
      // Hosted sign-in refreshes the dashboard in place. A local session
      // needs a new document when it leaves the account form.
      if (local && left()) window.location.reload();
    };
  }, [local]);
  return null;
}
