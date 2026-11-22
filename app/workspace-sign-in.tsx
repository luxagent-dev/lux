"use client";

import { useEffect } from "react";
import { routeFromHash } from "../web/model";
import { authUrl } from "./auth-redirect";

// Mounted only for a signed-out visitor. Public anchors stay on the homepage;
// a workspace route transitions to sign-in with its full destination intact.
export default function WorkspaceSignIn() {
  useEffect(() => {
    const signIn = () => {
      const { hash, search } = window.location;
      // The router falls back to the feed for unrecognized public anchors.
      if (!hash || (routeFromHash(hash).name === "feed" && hash !== "#feed"))
        return;
      window.location.replace(authUrl("/sign-in", "/" + search + hash));
    };
    signIn();
    window.addEventListener("hashchange", signIn);
    return () => window.removeEventListener("hashchange", signIn);
  }, []);
  return null;
}
