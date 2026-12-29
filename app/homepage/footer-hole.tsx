"use client";

import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import { useAtHome } from "./action-link.tsx";

// The other public pages share this footer, and must not load the picture.
const BlackHole = dynamic(() =>
  import("./black-hole.tsx").then((module) => module.BlackHole),
);

export function FooterHole() {
  return useAtHome() ? <BlackHole className="footer-hole" /> : null;
}

/** What the footer has on the homepage only, and what the other pages have there. */
export function AtHome({
  children,
  elsewhere,
}: {
  children: ReactNode;
  elsewhere?: ReactNode;
}) {
  return useAtHome() ? children : elsewhere;
}
