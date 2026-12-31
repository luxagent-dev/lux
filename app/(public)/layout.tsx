import type { Viewport } from "next";
import type { ReactNode } from "react";
import { Footer } from "../homepage/footer";
import { Landing } from "../homepage/landing";
import { signedInScript } from "../homepage/signed-in";
import { SiteBar } from "../homepage/site-bar";

export const viewport: Viewport = { themeColor: "#040404" };

// Every public page shares this frame, the homepage included. It stays in place
// from one page to the next, so the top bar never reloads or moves.
export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <Landing>
      <script dangerouslySetInnerHTML={{ __html: signedInScript }} />
      <SiteBar />
      {children}
      <Footer />
    </Landing>
  );
}
