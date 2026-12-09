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
      // The router falls back to Home for unrecognized public anchors, and
      // #home is itself an anchor on the public homepage.
      if (!hash || routeFromHash(hash).name === "home") return;
      window.location.replace(authUrl("/sign-in", "/" + search + hash));
    };
    signIn();
    window.addEventListener("hashchange", signIn);
    return () => window.removeEventListener("hashchange", signIn);
  }, []);
  return null;
}
