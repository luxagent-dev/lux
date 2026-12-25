import type { Viewport } from "next";
import type { ReactNode } from "react";
import {
  hero,
  pageLinks,
  sections,
  signIn,
  site,
} from "../homepage/content/site";
import { Footer } from "../homepage/footer";
import { Landing } from "../homepage/landing";
import { Nav } from "../homepage/nav";

export const viewport: Viewport = { themeColor: "#040404" };

// Every public page shares this frame, the homepage included. It stays in place
// from one page to the next, so the top bar never reloads or moves.
export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <Landing>
      <Nav
        brand={site.brand}
        sections={sections}
        pages={pageLinks}
        signIn={signIn}
        start={hero.cta}
      />
      {children}
      <Footer />
    </Landing>
  );
}
